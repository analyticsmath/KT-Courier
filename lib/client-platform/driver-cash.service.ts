import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { hasPermission } from "@/lib/auth/permissions";
import { adjustCashOnDelivery, reconcileCashCollection } from "@/lib/services/cash-on-delivery.service";
import { PlatformError } from "./contracts";
import type { AuthenticatedUser } from "@/types/domain";
import { withLedgerRetry } from "@/lib/ledger/retry";
import {
  buildOverdueDriverCashWhere,
  DRIVER_CASH_TIMEZONE,
  isCashOnDeliveryOverdue,
} from "@/lib/services/driver-cash-overdue-policy";
import {
  emitAdminAlertNonBlocking,
  recordAdminAlertIntentInTx,
  type AdminAlertEventInput,
} from "@/lib/notifications/admin-alert-dispatch.service";
export const DepositSchema = z
  .object({
    orderId: z.string().cuid(),
    amount: z
      .string()
      .regex(/^\d+(\.\d{1,2})?$/)
      .refine(
        (v) =>
          new Prisma.Decimal(v).gt(0) && new Prisma.Decimal(v).lte("1000000"),
      ),
    bankReference: z.string().trim().min(4).max(120),
    remittanceMethod: z.enum(["BANK_DEPOSIT", "IN_PERSON"]).optional(),
    privateMediaReference: z.string().regex(/^PMO-[0-9a-f-]{36}$/i).optional(),
    operationId: z.string().regex(/^[A-Za-z0-9_-]{12,100}$/),
  })
  .strict()
  .refine(v => (v.remittanceMethod ?? "BANK_DEPOSIT") === "IN_PERSON" || Boolean(v.privateMediaReference), {
    path: ["privateMediaReference"], message: "Upload the original deposit slip before submitting the bank remittance.",
  });
export const DepositReviewSchema = z
  .object({
    decision: z.enum(["CONFIRM", "REJECT"]),
    note: z.string().trim().min(10).max(500),
    bankReceiptVerified: z.boolean(),
    handoverReceived: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.decision !== "CONFIRM" || v.bankReceiptVerified || v.handoverReceived, {
    message: "Verify bank receipt or actual cash handover before confirming.",
  });
export const BankInstructionsSchema = z
  .object({
    bankName: z.string().trim().min(2).max(100),
    accountName: z.string().trim().min(2).max(150),
    accountNumber: z.string().regex(/^\d{6,30}$/),
    branchCode: z.string().regex(/^\d{4,12}$/),
    referenceHint: z.string().trim().min(3).max(150),
    // Historic configuration is readable; the approved current workflow is bank-only.
    handoverEnabled: z.boolean().optional().default(false),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();
const BANK_KEY = "client_cash_deposit_bank";
async function activeDriver(userId: string) {
  const d = await prisma.driverProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      status: true,
      cashLimitAmount: true,
      user: { select: { role: true, status: true } },
    },
  });
  if (
    !d ||
    d.status !== "ACTIVE" ||
    d.user.status !== "ACTIVE" ||
    d.user.role !== "DRIVER"
  )
    throw new PlatformError(
      "DRIVER_ACCESS_DENIED",
      "An active driver profile is required.",
      403,
    );
  return d;
}
async function financeActor(user: AuthenticatedUser) {
  if (
    user.status !== "ACTIVE" ||
    !["ADMIN", "SUPER_ADMIN"].includes(user.role) ||
    !(await hasPermission({
      userId: user.id,
      role: user.role,
      permissionKey: "cod_operations.manage",
    }))
  )
    throw new PlatformError(
      "CASH_REVIEW_FORBIDDEN",
      "Cash operations permission is required.",
      403,
    );
}
export async function readBankInstructions() {
  const r = await prisma.systemSetting.findUnique({
    where: { key: BANK_KEY },
    select: { value: true },
  });
  const p = BankInstructionsSchema.safeParse(r?.value);
  return p.success ? { ...p.data, handoverEnabled: false } : null;
}
export async function saveBankInstructions(
  user: AuthenticatedUser,
  input: z.input<typeof BankInstructionsSchema>,
) {
  await financeActor(user);
  input = BankInstructionsSchema.parse(input);
  if (input.handoverEnabled) throw new PlatformError("CASH_HANDOVER_NOT_ENABLED", "New cash settlement uses verified bank deposits only. A separate reviewed policy is required for physical handover.", 422);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${BANK_KEY}))`;
    const prior = await tx.systemSetting.findUnique({
      where: { key: BANK_KEY },
      select: { value: true },
    });
    const parsed = BankInstructionsSchema.safeParse(prior?.value);
    const version = parsed.success ? parsed.data.expectedVersion : 0;
    if (version !== input.expectedVersion)
      throw new PlatformError(
        "BANK_CONFIGURATION_CHANGED",
        "Reload the bank instructions before saving.",
        409,
      );
    const value = { ...input, handoverEnabled: false, expectedVersion: version + 1 };
    await tx.systemSetting.upsert({
      where: { key: BANK_KEY },
      create: {
        key: BANK_KEY,
        label: "Driver cash deposit instructions",
        type: "JSON",
        value,
      },
      update: { value },
    });
    await tx.adminActivityLog.create({
      data: {
        actorUserId: user.id,
        action: "UPDATE",
        entityType: "SystemSetting",
        entityId: BANK_KEY,
        message: "Cash deposit banking instructions updated",
        metadata: { version: version + 1 },
      },
    });
    return { saved: true, version: version + 1 };
  });
}
/** Only a fully collected order with an outstanding bank-remittance suspense is
 * eligible for a recovery deposit; physical-delivery exceptions are separate. */
function recoverableRemittance(row: {
  status: string; cashCollected: Prisma.Decimal; cashReconciled: Prisma.Decimal;
  cashObligation?: Prisma.Decimal; remittanceDiscrepancy?: Prisma.Decimal;
  suspenseJournalId?: string | null; reconciliationStatus?: string;
}) {
  return row.status === "UNDER_RECONCILIATION" && row.reconciliationStatus === "UNDER_RECONCILIATION" &&
    Boolean(row.suspenseJournalId) && Boolean(row.cashObligation?.equals(row.cashCollected)) &&
    Boolean(row.remittanceDiscrepancy?.gt(0) && row.cashCollected.sub(row.cashReconciled).equals(row.remittanceDiscrepancy));
}

export async function driverCashSummary(
  userId: string,
  now: Date = new Date(),
) {
  const driver = await activeDriver(userId);
  const cashOrderSelect = {
    orderId: true, collectorDriverId: true, authoritativePayable: true,
    digitalPaid: true, cashObligation: true, cashCollected: true,
    cashReconciled: true, collectedAt: true, remittanceDueAt: true, status: true,
    suspenseJournalId: true, remittanceDiscrepancy: true, reconciliationStatus: true,
    order: { select: { orderNumber: true, status: true } },
  } as const;
  const driverOrderScope = {
    OR: [
      { collectorDriverId: driver.id },
      { order: { currentDriverProfileId: driver.id } },
    ],
  };
  const [collected, custody, rows, actionableRows, overdueAgg, oldestOverdueRow, deposits, bankInstructions, assignedCash] =
    await Promise.all([
      prisma.cashOnDelivery.aggregate({
        where: { collectorDriverId: driver.id },
        _sum: { cashCollected: true, cashReconciled: true },
      }),
      prisma.ledgerAccount.aggregate({
        where: {
          wallet: { ownerType: "DRIVER", ownerId: driver.id },
          purpose: "CASH_CLEARING",
          category: "ASSET",
          currency: "ZAR",
          status: "ACTIVE",
        },
        _sum: { currentBalance: true },
      }),
      prisma.cashOnDelivery.findMany({
        where: driverOrderScope,
        select: cashOrderSelect,
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      // A display history cap must never hide an older unremitted collection
      // or an assigned delivery still requiring cash collection. Include the
      // oldest actionable work separately (101st record signals pagination).
      prisma.cashOnDelivery.findMany({
        where: {
          AND: [driverOrderScope, { OR: [{ status: { in: ["READY_FOR_COLLECTION", "COLLECTED"] } }, { status: "UNDER_RECONCILIATION", reconciliationStatus: "UNDER_RECONCILIATION", suspenseJournalId: { not: null }, remittanceDiscrepancy: { gt: 0 } }] }],
        },
        select: cashOrderSelect,
        orderBy: { createdAt: "asc" },
        take: 101,
      }),
      prisma.cashOnDelivery.aggregate({
        where: buildOverdueDriverCashWhere(now, { collectorDriverId: driver.id }),
        _count: { _all: true },
        _sum: { cashCollected: true, cashReconciled: true },
      }),
      prisma.cashOnDelivery.findFirst({
        where: buildOverdueDriverCashWhere(now, { collectorDriverId: driver.id }),
        orderBy: [{ remittanceDueAt: "asc" }, { collectedAt: "asc" }],
        select: { remittanceDueAt: true, collectedAt: true },
      }),
      prisma.driverCashDeposit.findMany({
        where: { driverProfileId: driver.id },
        select: {
          id: true,
          orderId: true,
          amount: true,
          bankReference: true,
          remittanceMethod: true,
          status: true,
          reviewNote: true,
          privateMediaObject: { select: { publicReference: true, status: true } },
          createdAt: true,
          reviewedAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      readBankInstructions(),
      // An accepted/offered cash delivery consumes the same cap as currency
      // physically held. Never show misleading free capacity by omitting it.
      prisma.orderAssignment.findMany({
        where: { driverProfileId: driver.id, status: { in: ["ASSIGNED", "ACCEPTED"] } },
        select: { order: { select: { cashOnDelivery: {
          select: { cashObligation: true, cashCollected: true, status: true },
        } } } },
      }),
    ]);
  // Combine actionable work with recent history using order identity, without
  // displaying duplicate records or altering the authoritative aggregate sums.
  const orderedRows = [...actionableRows.slice(0, 100), ...rows];
  const visibleRows = [...new Map(orderedRows.map(row => [row.orderId, row])).values()];
  // Recent history is capped for display. An older active remittance must
  // still disable a second submission for the same delivery; using only the
  // latest 100 deposits here produced an incorrect driver action.
  const collectibleOrderIds = visibleRows
    .filter((r) => r.collectorDriverId === driver.id && (r.status === "COLLECTED" || recoverableRemittance(r)))
    .map((r) => r.orderId);
  const activeRemittances = collectibleOrderIds.length
    ? await prisma.driverCashDeposit.findMany({
        where: {
          driverProfileId: driver.id,
          orderId: { in: collectibleOrderIds },
          status: { in: ["PENDING", "PROCESSING"] },
        },
        select: { orderId: true },
      })
    : [];
  const activeBatchAllocations =
    collectibleOrderIds.length && typeof prisma.driverCashRemittanceAllocation?.findMany === "function"
      ? await prisma.driverCashRemittanceAllocation.findMany({
          where: {
            orderId: { in: collectibleOrderIds },
            status: "PENDING",
            batch: { driverProfileId: driver.id, status: { in: ["PENDING", "PROCESSING"] } },
          },
          select: { orderId: true, amount: true },
        })
      : [];
  const remittedOrderIds = new Set(activeRemittances.map((r) => r.orderId));
  const pendingAllocatedByOrder = new Map<string, Prisma.Decimal>();
  for (const alloc of activeBatchAllocations) {
    pendingAllocatedByOrder.set(
      alloc.orderId,
      (pendingAllocatedByOrder.get(alloc.orderId) ?? new Prisma.Decimal(0)).add(alloc.amount),
    );
  }
  const cashLimit = driver.cashLimitAmount ?? new Prisma.Decimal("1000.00");
  const heldAmount = custody._sum.currentBalance ?? new Prisma.Decimal(0);
  const reservedAmount = assignedCash.reduce((sum, assignment) => {
    const cod = assignment.order.cashOnDelivery;
    if (!cod || ["CANCELLED", "RECONCILED"].includes(cod.status)) return sum;
    return sum.add(Prisma.Decimal.max(cod.cashObligation.sub(cod.cashCollected), new Prisma.Decimal(0)));
  }, new Prisma.Decimal(0));
  const exposure = heldAmount.add(reservedAmount);
  const overdueCount = overdueAgg._count._all ?? 0;
  const overdueAmount = Prisma.Decimal.max(
    (overdueAgg._sum.cashCollected ?? new Prisma.Decimal(0)).sub(
      overdueAgg._sum.cashReconciled ?? new Prisma.Decimal(0),
    ),
    new Prisma.Decimal(0),
  );
  const oldestDueAt =
    oldestOverdueRow?.remittanceDueAt ?? oldestOverdueRow?.collectedAt ?? null;
  return {
    cashCapacity: {
      limit: cashLimit.toFixed(2),
      held: heldAmount.toFixed(2),
      reserved: reservedAmount.toFixed(2),
      exposure: exposure.toFixed(2),
      remaining: Prisma.Decimal.max(cashLimit.sub(exposure), new Prisma.Decimal(0)).toFixed(2),
      atLimit: exposure.greaterThanOrEqualTo(cashLimit),
    },
    overdueRemittance: {
      timezone: DRIVER_CASH_TIMEZONE,
      overdueCount,
      overdueAmountZar: overdueAmount.toFixed(2),
      oldestDueAt: oldestDueAt ? oldestDueAt.toISOString() : null,
      newCodAssignmentsBlocked: overdueCount > 0,
    },
    totals: {
      collected: (
        collected._sum.cashCollected ?? new Prisma.Decimal(0)
      ).toFixed(2),
      remitted: (
        collected._sum.cashReconciled ?? new Prisma.Decimal(0)
      ).toFixed(2),
      held: (custody._sum.currentBalance ?? new Prisma.Decimal(0)).toFixed(2),
    },
    bankInstructions,
    handoverEnabled: bankInstructions?.handoverEnabled === true,
    hasMoreActionableOrders: actionableRows.length > 100,
    orders: visibleRows.map((r) => ({
      orderId: r.orderId,
      orderNumber: r.order.orderNumber,
      total: r.authoritativePayable.toFixed(2),
      digitalPaid: r.digitalPaid.toFixed(2),
      cashRequired: r.cashObligation.toFixed(2),
      cashCollected: r.cashCollected.toFixed(2),
      cashDeposited: r.cashReconciled.toFixed(2),
      depositDue: Prisma.Decimal.max(0, r.cashCollected.sub(r.cashReconciled)).toFixed(2),
      remittanceDueAt: r.remittanceDueAt ? r.remittanceDueAt.toISOString() : null,
      isOverdue: isCashOnDeliveryOverdue(
        {
          status: r.status,
          remittanceDueAt: r.remittanceDueAt,
          collectedAt: r.collectedAt,
        },
        now,
      ),
      status: r.status,
      canCollect:
        r.status === "READY_FOR_COLLECTION" &&
        ["IN_TRANSIT", "DELIVERY_ATTEMPTED", "DELIVERED", "COMPLETED"].includes(
          r.order.status,
        ),
      canDeposit:
        r.collectorDriverId === driver.id &&
        (r.status === "COLLECTED" || recoverableRemittance(r)) &&
        !remittedOrderIds.has(r.orderId) &&
        r.cashCollected.sub(r.cashReconciled).sub(pendingAllocatedByOrder.get(r.orderId) ?? new Prisma.Decimal(0)).gt(0),
    })),
    deposits: deposits.map((d) => ({
      ...d,
      proofReference: d.privateMediaObject?.publicReference ?? null,
      privateMediaObject: undefined,
      amount: d.amount.toFixed(2),
      createdAt: d.createdAt.toISOString(),
      reviewedAt: d.reviewedAt?.toISOString() ?? null,
    })),
  };
}
/**
 * A proof is a financial evidence artifact, not merely an upload ID.
 * Serialize submissions by the server-computed content digest across both
 * remittance forms. Rejected slips may be re-uploaded for corrected review.
 */
async function assertUnusedDepositProof(tx: Prisma.TransactionClient, proof: { id: string; checksum: string }) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit-proof:${proof.checksum}`}))`;
  const where = {
    OR: [
      { privateMediaObjectId: proof.id },
      { status: { in: ["PENDING", "PROCESSING", "CONFIRMED"] }, privateMediaObject: { is: { checksum: proof.checksum } } },
    ],
  };
  const [usedSingle, usedBatch] = await Promise.all([
    tx.driverCashDeposit.findFirst({ where, select: { id: true } }),
    typeof tx.driverCashRemittanceBatch?.findFirst === "function"
      ? tx.driverCashRemittanceBatch.findFirst({ where, select: { id: true } })
      : null,
  ]);
  if (usedSingle || usedBatch) throw new PlatformError(
    "DEPOSIT_PROOF_REUSED", "This deposit slip was already submitted for another deposit.", 409,
  );
}

export async function submitDriverDeposit(
  userId: string,
  input: z.infer<typeof DepositSchema>,
) {
  input = DepositSchema.parse(input);
  const driver = await activeDriver(userId);
  const method = input.remittanceMethod ?? "BANK_DEPOSIT";
  const bank = await readBankInstructions();
  if (!bank)
    throw new PlatformError("BANK_INSTRUCTIONS_MISSING", "Remittance instructions have not been configured. Contact KT support.", 409);
  if (method === "IN_PERSON" && bank.handoverEnabled !== true)
    throw new PlatformError("CASH_HANDOVER_NOT_ENABLED", "Direct cash handover is not authorized for drivers.", 409);
  let pendingAlert: AdminAlertEventInput | null = null;
  const submitted = await withLedgerRetry(() => prisma.$transaction(
    async (tx) => {
      pendingAlert = null;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit:${input.operationId}`}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit-order:${input.orderId}`}))`;
      const prior = await tx.driverCashDeposit.findUnique({
        where: { operationId: input.operationId },
      });
      const amount = new Prisma.Decimal(input.amount);
      if (prior) {
        if (
          prior.driverProfileId !== driver.id ||
          prior.orderId !== input.orderId ||
          !prior.amount.equals(amount) ||
          prior.bankReference !== input.bankReference ||
          prior.remittanceMethod !== method ||
          (method === "BANK_DEPOSIT" && prior.privateMediaObjectId !==
            (await tx.privateMediaObject.findUnique({ where: { publicReference: input.privateMediaReference! }, select: { id: true } }))?.id)
        )
          throw new PlatformError(
            "DEPOSIT_OPERATION_CONFLICT",
            "This deposit reference belongs to a different request.",
            409,
          );
        return { id: prior.id, status: prior.status, replayed: true };
      }
      const cod = await tx.cashOnDelivery.findUnique({
        where: { orderId: input.orderId },
      });
      if (
        !cod ||
        cod.collectorDriverId !== driver.id ||
        (cod.status !== "COLLECTED" && !recoverableRemittance(cod))
      )
        throw new PlatformError(
          "CASH_DEPOSIT_NOT_ELIGIBLE",
          "Only your collected cash can be submitted for deposit verification.",
          403,
        );
      if (!amount.equals(cod.cashCollected.sub(cod.cashReconciled)))
        throw new PlatformError(
          "DEPOSIT_AMOUNT_MISMATCH",
          "Deposit the full outstanding collected cash for this delivery.",
          422,
        );
      if (await tx.driverCashDeposit.findFirst({ where: { orderId: input.orderId, status: { in: ["PENDING", "PROCESSING"] } } }))
        throw new PlatformError("CASH_DEPOSIT_ALREADY_SUBMITTED", "This delivery already has a deposit awaiting review or confirmed receipt.", 409);
      if (typeof tx.driverCashRemittanceAllocation?.findFirst === "function") {
        const activeAlloc = await tx.driverCashRemittanceAllocation.findFirst({
          where: { orderId: input.orderId, batch: { status: { in: ["PENDING", "PROCESSING"] } } },
          select: { id: true },
        });
        if (activeAlloc) {
          throw new PlatformError("CASH_DEPOSIT_ALREADY_SUBMITTED", "This delivery already has an active multi-order remittance awaiting review.", 409);
        }
      }
      let proofId: string | null = null;
      if (method === "BANK_DEPOSIT") {
        const proof = await tx.privateMediaObject.findUnique({
          where: { publicReference: input.privateMediaReference! },
          select: {
            id: true, ownerType: true, ownerId: true, purpose: true,
            status: true, detectedMimeType: true, byteSize: true, checksum: true,
            createdByUserId: true,
          },
        });
        if (!proof || proof.ownerType !== "DRIVER" || proof.ownerId !== driver.id
          || proof.createdByUserId !== userId || proof.purpose !== "DRIVER_CASH_DEPOSIT_RECEIPT"
          || proof.status !== "READY" || !proof.checksum || !proof.byteSize || !proof.detectedMimeType) {
          throw new PlatformError("DEPOSIT_PROOF_NOT_VERIFIED",
            "Upload a valid bank deposit slip to your private driver documents before submitting.", 422);
        }
        await assertUnusedDepositProof(tx, { id: proof.id, checksum: proof.checksum });
        proofId = proof.id;
      }
      const row = await tx.driverCashDeposit.create({
        data: {
          orderId: input.orderId, bankReference: input.bankReference, operationId: input.operationId,
          amount, remittanceMethod: method, driverProfileId: driver.id, privateMediaObjectId: proofId,
        },
        select: { id: true, status: true },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId: userId,
          action: "CREATE",
          entityType: "DriverCashDeposit",
          entityId: row.id,
          message: method === "IN_PERSON"
            ? "Driver requested physical cash handover verification"
            : "Driver submitted bank deposit for verification",
          metadata: {
            remittanceMethod: method,
            orderId: input.orderId,
            driverProfileId: driver.id,
            amount: amount.toFixed(2),
            proofId,
            proofValidated: method === "BANK_DEPOSIT",
          },
        },
      });
      pendingAlert = {
        eventType: "DRIVER_CASH_DEPOSIT_SUBMITTED",
        aggregateReference: `cash-deposit:${row.id}`,
        title: `Driver cash deposit R${amount.toFixed(2)}`,
        summary: `Driver ${driver.id} submitted ${method} cash deposit for order ${input.orderId}.`,
        adminPath: "/admin/cash-deposits",
        relatedOrderId: input.orderId,
        metadata: {
          depositId: row.id,
          remittanceMethod: method,
          amountZar: amount.toFixed(2),
        },
      };
      await recordAdminAlertIntentInTx(tx, pendingAlert);
      return { ...row, replayed: false };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  ));
  if (!submitted.replayed && pendingAlert) {
    await emitAdminAlertNonBlocking(pendingAlert);
  }
  return submitted;
}
async function matchingReceipt(row: {
  id: string;
  orderId: string;
  driverProfileId: string;
  amount: Prisma.Decimal;
  bankReference: string;
  remittanceMethod: string;
  reviewedByUserId: string | null;
}) {
  const receipt = await prisma.cashOnDeliveryReconciliation.findUnique({
    where: { operationId: `cash-deposit:${row.id}` },
    include: { cashOnDelivery: { select: { orderId: true } } },
  });
  if (!receipt) {
    const recovered = await prisma.cashOnDeliveryEvent.findUnique({
      where: { operationId: `adjust:cash-deposit:${row.id}` },
      include: { cashOnDelivery: { select: { orderId: true, collectorDriverId: true, adjustmentJournalId: true } } },
    });
    if (!recovered) return null;
    const facts = recovered.safeEvidence as Record<string, unknown> | null;
    if (recovered.eventType !== "ADMIN_ADJUSTED" || recovered.actorUserId !== row.reviewedByUserId ||
        recovered.cashOnDelivery.orderId !== row.orderId || recovered.cashOnDelivery.collectorDriverId !== row.driverProfileId ||
        facts?.adjustmentType !== "RECOVER_FROM_DRIVER" || facts?.amount !== row.amount.toFixed(2) ||
        facts?.evidenceReference !== `${row.remittanceMethod === "IN_PERSON" ? "HANDOVER" : "BANK"}:${row.bankReference}` ||
        !facts?.journalId || facts.journalId !== recovered.cashOnDelivery.adjustmentJournalId) {
      throw new PlatformError("DEPOSIT_RECEIPT_CONFLICT", "The recovery receipt does not match this deposit.", 409);
    }
    return recovered;
  }
  if (
    receipt.cashOnDelivery.orderId !== row.orderId ||
    receipt.collectorDriverId !== row.driverProfileId ||
    !receipt.receivedAmount.equals(row.amount) ||
    receipt.evidenceReference !== `${row.remittanceMethod === "IN_PERSON" ? "HANDOVER" : "BANK"}:${row.bankReference}` ||
    receipt.reconciledByUserId !== row.reviewedByUserId
  )
    throw new PlatformError(
      "DEPOSIT_RECEIPT_CONFLICT",
      "The reconciliation receipt does not match this deposit.",
      409,
    );
  return receipt;
}
export async function reviewDriverDeposit(
  user: AuthenticatedUser,
  id: string,
  input: z.infer<typeof DepositReviewSchema>,
) {
  await financeActor(user);
  input = DepositReviewSchema.parse(input);
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit-review:${id}`}))`;
    const row = await tx.driverCashDeposit.findUnique({ where: { id } });
    if (!row)
      throw new PlatformError("DEPOSIT_NOT_FOUND", "Deposit not found.", 404);
    const driverProfile = await tx.driverProfile.findUnique({
      where: { id: row.driverProfileId },
      select: { userId: true },
    });
    if (driverProfile && driverProfile.userId === user.id) {
      throw new PlatformError("FORBIDDEN", "A driver cannot review or confirm their own cash deposit.", 403);
    }
    if (input.decision === "CONFIRM") {
      if (row.remittanceMethod === "IN_PERSON" && !input.handoverReceived)
        throw new PlatformError("HANDOVER_RECEIPT_NOT_VERIFIED", "Confirm only after actually receiving and counting the cash in person.", 422);
      if (row.remittanceMethod !== "IN_PERSON" && !input.bankReceiptVerified)
        throw new PlatformError("BANK_RECEIPT_NOT_VERIFIED", "Confirm only after independently verifying the deposited funds on the bank statement.", 422);
      // Legacy deposits are grandfathered for independent bank-statement review.
      // New uploaded evidence must remain available and untampered through confirmation.
      if (row.remittanceMethod === "BANK_DEPOSIT" && row.privateMediaObjectId) {
        const proof = await tx.privateMediaObject.findUnique({
          where: { id: row.privateMediaObjectId },
          select: { status: true, purpose: true, ownerType: true, ownerId: true, checksum: true },
        });
        if (!proof || !["READY", "RETAINED"].includes(proof.status) ||
            proof.purpose !== "DRIVER_CASH_DEPOSIT_RECEIPT" || proof.ownerType !== "DRIVER" ||
            proof.ownerId !== row.driverProfileId || !proof.checksum) {
          throw new PlatformError("DEPOSIT_PROOF_UNAVAILABLE", "The linked bank receipt is unavailable or no longer valid. Escalate to finance review.", 409);
        }
      }
    }
    if (row.status === "CONFIRMED" && input.decision === "CONFIRM") return row;
    if (row.status === "REJECTED" && input.decision === "REJECT") return row;
    if (
      !["PENDING", "PROCESSING"].includes(row.status) ||
      (row.status === "PROCESSING" &&
        (input.decision !== "CONFIRM" || row.reviewedByUserId !== user.id))
    )
      throw new PlatformError(
        "DEPOSIT_REVIEW_CONFLICT",
        "This deposit is being processed or was already reviewed.",
        409,
      );
    if (row.status === "PROCESSING") return row;
    const updated = await tx.driverCashDeposit.update({
      where: { id },
      data: {
        status: input.decision === "REJECT" ? "REJECTED" : "PROCESSING",
        reviewedByUserId: user.id,
        reviewedAt: new Date(),
        reviewNote: input.note,
      },
    });
    await tx.adminActivityLog.create({
      data: {
        actorUserId: user.id,
        action: "UPDATE",
        entityType: "DriverCashDeposit",
        entityId: id,
        message:
          input.decision === "REJECT"
            ? "Cash remittance evidence rejected"
            : row.remittanceMethod === "IN_PERSON"
              ? "Physical cash received and counted; reconciliation started"
              : "Bank receipt verified; cash reconciliation started",
        metadata: { decision: input.decision, note: input.note, remittanceMethod: row.remittanceMethod },
      },
    });
    return updated;
  });
  if (row.status === "REJECTED") {
    void emitAdminAlertNonBlocking({
      eventType: "COD_RECONCILIATION_DISCREPANCY",
      aggregateReference: `cash-deposit-rejected:${row.id}`,
      title: `COD remittance rejected (R${row.amount.toFixed(2)})`,
      summary: `Admin rejected ${row.remittanceMethod} remittance evidence for order ${row.orderId}.`,
      adminPath: "/admin/cash-deposits",
      relatedOrderId: row.orderId,
      metadata: {
        depositId: row.id,
        remittanceMethod: row.remittanceMethod,
        amountZar: row.amount.toFixed(2),
      },
    });
    return { id: row.id, status: row.status };
  }
  if (row.status === "CONFIRMED")
    return { id: row.id, status: row.status };
  if (!(await matchingReceipt(row))) {
    try {
      const evidenceReference = `${row.remittanceMethod === "IN_PERSON" ? "HANDOVER" : "BANK"}:${row.bankReference}`;
      const cod = await prisma.cashOnDelivery.findUnique({ where: { orderId: row.orderId } });
      if (cod && recoverableRemittance(cod)) {
        await adjustCashOnDelivery({ orderId: row.orderId, actorUserId: user.id,
          adjustmentType: "RECOVER_FROM_DRIVER", adjustmentReason: input.note,
          expectedAmount: row.amount.toFixed(2), evidenceReference, operationId: `cash-deposit:${row.id}`,
        });
      } else {
        await reconcileCashCollection({
          orderId: row.orderId, actorUserId: user.id, receivedAmount: row.amount.toFixed(2),
          operationId: `cash-deposit:${row.id}`, evidenceReference,
        });
      }
    } catch (e) {
      if (!(await matchingReceipt(row))) throw e;
    }
  }
  if (!(await matchingReceipt(row)))
    throw new PlatformError(
      "DEPOSIT_RECEIPT_MISSING",
      "Cash reconciliation has not completed. Retry verification.",
      409,
    );
  await prisma.$transaction(async (tx) => {
    const changed = await tx.driverCashDeposit.updateMany({
      where: { id, status: "PROCESSING", reviewedByUserId: user.id },
      data: { status: "CONFIRMED", reviewedAt: new Date() },
    });
    if (!changed.count) {
      const current = await tx.driverCashDeposit.findUnique({
        where: { id },
        select: { status: true },
      });
      if (current?.status !== "CONFIRMED")
        throw new PlatformError(
          "DEPOSIT_REVIEW_CONFLICT",
          "The deposit state changed. Reload before retrying.",
          409,
        );
    }
    if (changed.count)
      await tx.adminActivityLog.create({
        data: {
          actorUserId: user.id,
          action: "UPDATE",
          entityType: "DriverCashDeposit",
          entityId: id,
          message:
            row.remittanceMethod === "IN_PERSON"
              ? "Physical cash handover confirmed against posted reconciliation receipt"
              : "Bank deposit confirmed against posted reconciliation receipt",
          metadata: { orderId: row.orderId, remittanceMethod: row.remittanceMethod },
        },
      });
  });
  void emitAdminAlertNonBlocking({
    eventType: "COD_REMITTANCE_RECONCILED",
    aggregateReference: `cash-deposit-confirmed:${id}`,
    title: `COD remittance reconciled (R${row.amount.toFixed(2)})`,
    summary: `${row.remittanceMethod} remittance verified for order ${row.orderId}.`,
    adminPath: "/admin/cash-deposits",
    relatedOrderId: row.orderId,
    metadata: {
      depositId: id,
      remittanceMethod: row.remittanceMethod,
      amountZar: row.amount.toFixed(2),
    },
  });
  return { id, status: "CONFIRMED" };
}
export async function listCashDeposits(user: AuthenticatedUser) {
  await financeActor(user);
  const related = {
    driver: { select: { driverCode: true, displayName: true } },
    order: { select: { orderNumber: true } },
    privateMediaObject: { select: { publicReference: true, status: true } },
  } as const;
  // A recent-history limit must never hide unreviewed deposits. Prioritize
  // oldest pending finance work, then include recent completed/rejected history.
  const [open, history] = await Promise.all([
    prisma.driverCashDeposit.findMany({
      where: { status: { in: ["PENDING", "PROCESSING"] } },
      orderBy: { createdAt: "asc" },
      take: 100,
      include: related,
    }),
    prisma.driverCashDeposit.findMany({
      where: { status: { notIn: ["PENDING", "PROCESSING"] } },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: related,
    }),
  ]);
  return [...open, ...history].map((r) => ({
    id: r.id,
    driverName: r.driver.displayName ?? r.driver.driverCode,
    driverCode: r.driver.driverCode,
    orderNumber: r.order.orderNumber,
    amount: r.amount.toFixed(2),
    bankReference: r.bankReference,
    remittanceMethod: r.remittanceMethod,
    proofReference: r.privateMediaObject?.publicReference ?? null,
    proofAvailable: r.privateMediaObject?.status === "READY",
    status: r.status,
    note: r.reviewNote,
    createdAt: r.createdAt.toISOString(),
  }));
}

export const RemittanceBatchSchema = z
  .object({
    totalAmount: z
      .string()
      .regex(/^\d+(\.\d{1,2})?$/)
      .refine((v) => new Prisma.Decimal(v).gt(0) && new Prisma.Decimal(v).lte("1000000")),
    bankReference: z.string().trim().min(4).max(120),
    depositDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((v) => {
        const d = new Date(`${v}T00:00:00.000Z`);
        return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
      }, "Provide a valid SAST deposit calendar date (YYYY-MM-DD)."),
    remittanceMethod: z.enum(["BANK_DEPOSIT", "IN_PERSON"]).optional().default("BANK_DEPOSIT"),
    privateMediaReference: z.string().regex(/^PMO-[0-9a-f-]{36}$/i).optional(),
    operationId: z.string().regex(/^[A-Za-z0-9_-]{12,100}$/),
    allocations: z
      .array(
        z.object({
          orderId: z.string().cuid(),
          amount: z
            .string()
            .regex(/^\d+(\.\d{1,2})?$/)
            .refine((v) => new Prisma.Decimal(v).gt(0) && new Prisma.Decimal(v).lte("1000000")),
        }).strict(),
      )
      .min(1)
      .max(50),
  })
  .strict()
  .refine((v) => v.remittanceMethod === "IN_PERSON" || Boolean(v.privateMediaReference), {
    path: ["privateMediaReference"],
    message: "Upload the original deposit slip before submitting the bank remittance.",
  });

function hashBatchRequest(input: z.infer<typeof RemittanceBatchSchema>, proofId: string | null): string {
  const sorted = [...input.allocations]
    .sort((a, b) => a.orderId.localeCompare(b.orderId))
    .map((a) => `${a.orderId}:${new Prisma.Decimal(a.amount).toFixed(2)}`);
  return createHash("sha256")
    .update(
      JSON.stringify({
        totalAmount: new Prisma.Decimal(input.totalAmount).toFixed(2),
        bankReference: input.bankReference,
        depositDate: input.depositDate,
        remittanceMethod: input.remittanceMethod,
        proofId,
        allocations: sorted,
      }),
    )
    .digest("hex");
}

export async function submitDriverRemittanceBatch(
  userId: string,
  rawInput: z.input<typeof RemittanceBatchSchema>,
) {
  const input = RemittanceBatchSchema.parse(rawInput);
  const seenOrders = new Set<string>();
  let allocationSum = new Prisma.Decimal(0);
  for (const alloc of input.allocations) {
    if (seenOrders.has(alloc.orderId)) {
      throw new PlatformError("BATCH_DUPLICATE_ORDER", "Each delivery can appear at most once in a remittance batch.", 422);
    }
    seenOrders.add(alloc.orderId);
    allocationSum = allocationSum.add(new Prisma.Decimal(alloc.amount));
  }
  const totalAmount = new Prisma.Decimal(input.totalAmount);
  if (!allocationSum.equals(totalAmount)) {
    throw new PlatformError(
      "BATCH_SUM_MISMATCH",
      "The sum of order remittance allocations must equal the total bank deposit amount.",
      422,
    );
  }
  const driver = await activeDriver(userId);
  const method = input.remittanceMethod;
  const bank = await readBankInstructions();
  if (!bank) {
    throw new PlatformError("BANK_INSTRUCTIONS_MISSING", "Remittance instructions have not been configured. Contact KT support.", 409);
  }
  if (method === "IN_PERSON" && bank.handoverEnabled !== true) {
    throw new PlatformError("CASH_HANDOVER_NOT_ENABLED", "Direct cash handover is not authorized for drivers.", 409);
  }

  let pendingAlert: AdminAlertEventInput | null = null;
  const submitted = await withLedgerRetry(() =>
    prisma.$transaction(
      async (tx) => {
        pendingAlert = null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit-batch:${input.operationId}`}))`;
        const orderedAllocs = [...input.allocations].sort((a, b) => a.orderId.localeCompare(b.orderId));
        for (const alloc of orderedAllocs) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit-order:${alloc.orderId}`}))`;
        }

        let proofId: string | null = null;
        let verifiedProof: { id: string; checksum: string; status: string } | null = null;
        if (method === "BANK_DEPOSIT") {
          const proof = await tx.privateMediaObject.findUnique({
            where: { publicReference: input.privateMediaReference! },
            select: {
              id: true, ownerType: true, ownerId: true, purpose: true,
              status: true, detectedMimeType: true, byteSize: true, checksum: true, createdByUserId: true,
            },
          });
          if (
            !proof ||
            proof.ownerType !== "DRIVER" ||
            proof.ownerId !== driver.id ||
            proof.createdByUserId !== userId ||
            proof.purpose !== "DRIVER_CASH_DEPOSIT_RECEIPT" ||
            !["READY", "RETAINED"].includes(proof.status) ||
            !proof.checksum ||
            !proof.byteSize ||
            !proof.detectedMimeType
          ) {
            throw new PlatformError(
              "DEPOSIT_PROOF_NOT_VERIFIED",
              "Upload a valid bank deposit slip to your private driver documents before submitting.",
              422,
            );
          }
          proofId = proof.id;
          verifiedProof = { id: proof.id, checksum: proof.checksum, status: proof.status };
        }
        const reqHash = hashBatchRequest(input, proofId);
        const prior = await tx.driverCashRemittanceBatch.findUnique({
          where: { operationId: input.operationId },
          include: { allocations: { orderBy: { orderId: "asc" } } },
        });
        if (prior) {
          if (prior.driverProfileId !== driver.id || prior.requestHash !== reqHash) {
            throw new PlatformError("DEPOSIT_OPERATION_CONFLICT", "This batch remittance operation conflicts with an existing submission.", 409);
          }
          return {
            id: prior.id,
            status: prior.status,
            totalAmount: prior.totalAmount.toFixed(2),
            allocationCount: prior.allocations.length,
            replayed: true,
          };
        }
        if (verifiedProof) {
          if (verifiedProof.status !== "READY") {
            throw new PlatformError("DEPOSIT_PROOF_NOT_VERIFIED", "Upload a new bank deposit slip before submitting.", 422);
          }
          await assertUnusedDepositProof(tx, verifiedProof);
        }

        const allocRows: Array<{
          orderId: string;
          cashOnDeliveryId: string;
          amount: Prisma.Decimal;
          reconciliationOperationId: string;
        }> = [];
        for (const alloc of orderedAllocs) {
          const cod = await tx.cashOnDelivery.findUnique({
            where: { orderId: alloc.orderId },
            select: { id: true, collectorDriverId: true, status: true, cashCollected: true, cashReconciled: true },
          });
          if (!cod || cod.collectorDriverId !== driver.id || cod.status !== "COLLECTED") {
            throw new PlatformError("CASH_DEPOSIT_NOT_ELIGIBLE", "Only your collected cash can be submitted for deposit verification.", 403);
          }
          const activeSingle = await tx.driverCashDeposit.findFirst({
            where: { orderId: alloc.orderId, status: { in: ["PENDING", "PROCESSING", "CONFIRMED"] } },
            select: { id: true },
          });
          if (activeSingle) {
            throw new PlatformError("CASH_DEPOSIT_ALREADY_SUBMITTED", "One of the selected orders already has a standalone deposit awaiting review.", 409);
          }
          const pendingBatchAgg = await tx.driverCashRemittanceAllocation.aggregate({
            where: { cashOnDeliveryId: cod.id, status: "PENDING", batch: { status: { in: ["PENDING", "PROCESSING"] } } },
            _sum: { amount: true },
          });
          const pendingAllocated = pendingBatchAgg._sum.amount ?? new Prisma.Decimal(0);
          const availableToRemit = cod.cashCollected.sub(cod.cashReconciled).sub(pendingAllocated);
          const allocAmount = new Prisma.Decimal(alloc.amount);
          if (allocAmount.greaterThan(availableToRemit)) {
            throw new PlatformError(
              "DEPOSIT_OVER_ALLOCATION",
              "Allocated remittance exceeds the unremitted cash balance on one or more orders.",
              422,
            );
          }
          allocRows.push({
            orderId: alloc.orderId,
            cashOnDeliveryId: cod.id,
            amount: allocAmount,
            reconciliationOperationId: `batch-alloc:${input.operationId}:${alloc.orderId}:${randomUUID().slice(0, 8)}`,
          });
        }

        const batch = await tx.driverCashRemittanceBatch.create({
          data: {
            driverProfileId: driver.id,
            totalAmount,
            remittanceMethod: method,
            bankReference: input.bankReference,
            depositDate: input.depositDate,
            privateMediaObjectId: proofId,
            operationId: input.operationId,
            requestHash: reqHash,
            allocations: { create: allocRows },
          },
          select: { id: true, status: true },
        });
        await tx.adminActivityLog.create({
          data: {
            actorUserId: userId,
            action: "CREATE",
            entityType: "DriverCashRemittanceBatch",
            entityId: batch.id,
            message: `Driver submitted multi-order remittance batch covering ${allocRows.length} order(s)`,
            metadata: {
              remittanceMethod: method,
              depositDate: input.depositDate,
              allocationCount: allocRows.length,
              totalAmount: totalAmount.toFixed(2),
              proofId,
            },
          },
        });
        pendingAlert = {
          eventType: "DRIVER_CASH_DEPOSIT_SUBMITTED",
          aggregateReference: `cash-batch:${batch.id}`,
          title: `Driver multi-order cash remittance R${totalAmount.toFixed(2)}`,
          summary: `Driver ${driver.id} submitted ${method} remittance covering ${allocRows.length} COD order(s) for ${input.depositDate}.`,
          adminPath: "/admin/cash-deposits",
          metadata: {
            batchId: batch.id,
            remittanceMethod: method,
            depositDate: input.depositDate,
            allocationCount: allocRows.length,
            amountZar: totalAmount.toFixed(2),
          },
        };
        await recordAdminAlertIntentInTx(tx, pendingAlert);
        return {
          id: batch.id,
          status: batch.status,
          totalAmount: totalAmount.toFixed(2),
          allocationCount: allocRows.length,
          replayed: false,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  if (!submitted.replayed && pendingAlert) {
    await emitAdminAlertNonBlocking(pendingAlert);
  }
  return submitted;
}

export async function reviewDriverRemittanceBatch(
  user: AuthenticatedUser,
  batchId: string,
  rawReview: z.infer<typeof DepositReviewSchema>,
) {
  await financeActor(user);
  const input = DepositReviewSchema.parse(rawReview);
  const staged = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`deposit-batch-review:${batchId}`}))`;
    const batch = await tx.driverCashRemittanceBatch.findUnique({
      where: { id: batchId },
      include: { allocations: { orderBy: { orderId: "asc" } } },
    });
    if (!batch) throw new PlatformError("DEPOSIT_NOT_FOUND", "Remittance batch not found.", 404);
    const driverProfile = await tx.driverProfile.findUnique({
      where: { id: batch.driverProfileId },
      select: { userId: true },
    });
    if (driverProfile && driverProfile.userId === user.id) {
      throw new PlatformError("FORBIDDEN", "A driver cannot review or confirm their own cash remittance batch.", 403);
    }
    if (input.decision === "CONFIRM") {
      if (batch.remittanceMethod === "IN_PERSON" && !input.handoverReceived) {
        throw new PlatformError("HANDOVER_RECEIPT_NOT_VERIFIED", "Confirm only after actually receiving and counting the cash in person.", 422);
      }
      if (batch.remittanceMethod !== "IN_PERSON" && !input.bankReceiptVerified) {
        throw new PlatformError("BANK_RECEIPT_NOT_VERIFIED", "Confirm only after independently verifying the deposited funds on the bank statement.", 422);
      }
      if (batch.remittanceMethod === "BANK_DEPOSIT" && batch.privateMediaObjectId) {
        const proof = await tx.privateMediaObject.findUnique({
          where: { id: batch.privateMediaObjectId },
          select: { status: true, purpose: true, ownerType: true, ownerId: true, checksum: true },
        });
        if (
          !proof ||
          !["READY", "RETAINED"].includes(proof.status) ||
          proof.purpose !== "DRIVER_CASH_DEPOSIT_RECEIPT" ||
          proof.ownerType !== "DRIVER" ||
          proof.ownerId !== batch.driverProfileId ||
          !proof.checksum
        ) {
          throw new PlatformError("DEPOSIT_PROOF_UNAVAILABLE", "The linked bank receipt is unavailable or no longer valid.", 409);
        }
      }
    }
    if (batch.status === "CONFIRMED" && input.decision === "CONFIRM") return { batch, terminal: true as const };
    if (batch.status === "REJECTED" && input.decision === "REJECT") return { batch, terminal: true as const };
    if (
      !["PENDING", "PROCESSING"].includes(batch.status) ||
      (batch.status === "PROCESSING" && (input.decision !== "CONFIRM" || batch.reviewedByUserId !== user.id))
    ) {
      throw new PlatformError("DEPOSIT_REVIEW_CONFLICT", "This remittance batch is being processed or was already reviewed.", 409);
    }
    if (input.decision === "REJECT") {
      const updated = await tx.driverCashRemittanceBatch.update({
        where: { id: batchId },
        data: { status: "REJECTED", reviewedByUserId: user.id, reviewedAt: new Date(), reviewNote: input.note },
        include: { allocations: { orderBy: { orderId: "asc" } } },
      });
      await tx.driverCashRemittanceAllocation.updateMany({
        where: { batchId },
        data: { status: "REJECTED" },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId: user.id,
          action: "UPDATE",
          entityType: "DriverCashRemittanceBatch",
          entityId: batchId,
          message: "Multi-order cash remittance batch rejected",
          metadata: { decision: "REJECT", note: input.note },
        },
      });
      return { batch: updated, terminal: true as const };
    }
    if (batch.status === "PROCESSING") return { batch, terminal: false as const };
    const processing = await tx.driverCashRemittanceBatch.update({
      where: { id: batchId },
      data: { status: "PROCESSING", reviewedByUserId: user.id, reviewedAt: new Date(), reviewNote: input.note },
      include: { allocations: { orderBy: { orderId: "asc" } } },
    });
    return { batch: processing, terminal: false as const };
  });

  if (staged.terminal) {
    if (staged.batch.status === "REJECTED") {
      void emitAdminAlertNonBlocking({
        eventType: "COD_RECONCILIATION_DISCREPANCY",
        aggregateReference: `cash-batch-rejected:${batchId}`,
        title: `COD remittance batch rejected (R${staged.batch.totalAmount.toFixed(2)})`,
        summary: `Admin rejected ${staged.batch.remittanceMethod} multi-order remittance (${staged.batch.allocations.length} orders).`,
        adminPath: "/admin/cash-deposits",
        metadata: { batchId, amountZar: staged.batch.totalAmount.toFixed(2) },
      });
    }
    return {
      id: staged.batch.id,
      status: staged.batch.status,
      totalAmount: staged.batch.totalAmount.toFixed(2),
      appliedAllocations: staged.batch.allocations.filter((a) => a.status === "APPLIED").length,
    };
  }

  const evidenceRef = `${staged.batch.remittanceMethod === "IN_PERSON" ? "HANDOVER" : "BANK"}:${staged.batch.bankReference}`;
  for (const alloc of staged.batch.allocations) {
    await reconcileCashCollection({
      orderId: alloc.orderId,
      actorUserId: user.id,
      receivedAmount: alloc.amount.toFixed(2),
      operationId: alloc.reconciliationOperationId,
      evidenceReference: evidenceRef,
      allowPartial: true,
    });
    const journal = await prisma.ledgerJournal.findUnique({
      where: { idempotencyKey: `cod-reconcile:${alloc.reconciliationOperationId}` },
      select: { id: true },
    });
    if (!journal) {
      throw new PlatformError("DEPOSIT_RECEIPT_MISSING", "Remittance allocation ledger journal missing.", 409);
    }
    await prisma.driverCashRemittanceAllocation.updateMany({
      where: { id: alloc.id, status: "PENDING" },
      data: { status: "APPLIED", journalId: journal.id },
    });
  }

  await prisma.$transaction(async (tx) => {
    const changed = await tx.driverCashRemittanceBatch.updateMany({
      where: { id: batchId, status: "PROCESSING", reviewedByUserId: user.id },
      data: { status: "CONFIRMED", reviewedAt: new Date() },
    });
    if (!changed.count) {
      const current = await tx.driverCashRemittanceBatch.findUnique({ where: { id: batchId }, select: { status: true } });
      if (current?.status !== "CONFIRMED") {
        throw new PlatformError("DEPOSIT_REVIEW_CONFLICT", "The batch state changed. Reload before retrying.", 409);
      }
    } else {
      await tx.adminActivityLog.create({
        data: {
          actorUserId: user.id,
          action: "UPDATE",
          entityType: "DriverCashRemittanceBatch",
          entityId: batchId,
          message: `Confirmed multi-order cash remittance batch (${staged.batch.allocations.length} allocation(s))`,
          metadata: {
            remittanceMethod: staged.batch.remittanceMethod,
            depositDate: staged.batch.depositDate,
            totalAmount: staged.batch.totalAmount.toFixed(2),
            allocationCount: staged.batch.allocations.length,
          },
        },
      });
    }
  });

  void emitAdminAlertNonBlocking({
    eventType: "COD_REMITTANCE_RECONCILED",
    aggregateReference: `cash-batch-confirmed:${batchId}`,
    title: `COD batch remittance reconciled (R${staged.batch.totalAmount.toFixed(2)})`,
    summary: `${staged.batch.remittanceMethod} multi-order remittance verified for ${staged.batch.allocations.length} order(s).`,
    adminPath: "/admin/cash-deposits",
    metadata: { batchId, amountZar: staged.batch.totalAmount.toFixed(2) },
  });

  return {
    id: batchId,
    status: "CONFIRMED",
    totalAmount: staged.batch.totalAmount.toFixed(2),
    appliedAllocations: staged.batch.allocations.length,
  };
}

export async function listDriverRemittanceBatches(userId: string) {
  const driver = await activeDriver(userId);
  const batches = await prisma.driverCashRemittanceBatch.findMany({
    where: { driverProfileId: driver.id },
    include: {
      privateMediaObject: { select: { publicReference: true, status: true } },
      allocations: { include: { order: { select: { orderNumber: true } } }, orderBy: { orderId: "asc" } },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return batches.map((b) => ({
    id: b.id,
    totalAmount: b.totalAmount.toFixed(2),
    bankReference: b.bankReference,
    depositDate: b.depositDate,
    remittanceMethod: b.remittanceMethod,
    proofReference: b.privateMediaObject?.publicReference ?? null,
    status: b.status,
    reviewNote: b.reviewNote,
    createdAt: b.createdAt.toISOString(),
    reviewedAt: b.reviewedAt?.toISOString() ?? null,
    allocations: b.allocations.map((a) => ({
      id: a.id,
      orderId: a.orderId,
      orderNumber: a.order.orderNumber,
      amount: a.amount.toFixed(2),
      status: a.status,
    })),
  }));
}

export async function listCashRemittanceBatches(user: AuthenticatedUser) {
  await financeActor(user);
  const batches = await prisma.driverCashRemittanceBatch.findMany({
    include: {
      driver: { select: { driverCode: true, displayName: true } },
      privateMediaObject: { select: { publicReference: true, status: true } },
      allocations: { include: { order: { select: { orderNumber: true } } }, orderBy: { orderId: "asc" } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return batches.map((b) => ({
    id: b.id,
    driverName: b.driver.displayName ?? b.driver.driverCode,
    driverCode: b.driver.driverCode,
    totalAmount: b.totalAmount.toFixed(2),
    bankReference: b.bankReference,
    depositDate: b.depositDate,
    remittanceMethod: b.remittanceMethod,
    proofReference: b.privateMediaObject?.publicReference ?? null,
    proofAvailable: b.privateMediaObject?.status === "READY",
    status: b.status,
    note: b.reviewNote,
    createdAt: b.createdAt.toISOString(),
    allocations: b.allocations.map((a) => ({
      id: a.id,
      orderId: a.orderId,
      orderNumber: a.order.orderNumber,
      amount: a.amount.toFixed(2),
      status: a.status,
    })),
  }));
}
