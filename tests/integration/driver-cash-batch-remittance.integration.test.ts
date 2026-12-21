import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { installSystemPermissionDefaults } from "@/lib/auth/permission-bootstrap";
import { assertSelectedPaymentMode } from "@/lib/payments/parcel-payment-method-selection";
import { assertMarketplaceCashJournals } from "@/lib/marketplace-checkout/payment-funding";
import { assertDriverCashCapacityForAssignment } from "@/lib/services/driver-cash-capacity.service";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { QA_ACCEPTANCE_PLATFORM_ACCOUNTS } from "@/lib/qa-acceptance/config";
import { COD_UNCOLLECTED_RECEIVABLE_ACCOUNT_CODE, COD_UNCOLLECTED_SUSPENSE_ACCOUNT_CODE, reportCodPhysicalDeliveryException, reviewCodPhysicalDeliveryException, resolveCodPhysicalDeliveryShortage } from "@/lib/services/cod-physical-delivery-exception.service";
import { createPromoterQualificationAuthorities } from "@/lib/promoters/qualification-authorities";
import { getCourierPaymentReadiness } from "@/lib/services/courier-payment-readiness.service";
import { describeCourierOrderPaymentSplitFromDb } from "@/lib/services/courier-payment-split-summary";
import { resolveCourierCashPayload } from "@/lib/notifications/courier-cash-payload";
import { ensureQaPlatformSandboxAccountsInTx } from "@/lib/qa-acceptance/ledger";
import { assertCashReadyForDeliveryWithinTransaction, recordCashCollection, reconcileCashCollection, adjustCashOnDelivery } from "@/lib/services/cash-on-delivery.service";
import {
  driverCashSummary,
  listCashRemittanceBatches,
  listDriverRemittanceBatches,
  reviewDriverRemittanceBatch,
  submitDriverDeposit,
  submitDriverRemittanceBatch,
} from "@/lib/client-platform/driver-cash.service";
import type { AuthenticatedUser } from "@/types/domain";

const db = new PrismaClient();
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const createdOrderIds: string[] = [];
const createdMediaIds: string[] = [];
const createdBatchIds: string[] = [];
let driverProfileId = "";
let driverUserId = "";
let otherDriverUserId = "";
let adminId = "";
let customerId = "";
let driverUser!: AuthenticatedUser;
let adminUser!: AuthenticatedUser;
let bankPrevious: unknown = null;
let bankExisted = false;

describe("P2-COD: R249 50/50 split, R900+R124.50 limit, and multi-order partial/full SAST bank remittance", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/no-db");
    if (
      process.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS !== "1" ||
      process.env.KT_NETWORK_DISABLED !== "true" ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.pathname !== "/kt_launch_test"
    ) {
      throw new Error("Disposable kt_launch_test PostgreSQL database is required.");
    }
    await installSystemPermissionDefaults(db);
    const [dUser, odUser, admin, cust] = await Promise.all([
      db.user.create({ data: { email: `codb-drv-${tag}@example.test`, role: "DRIVER", status: "ACTIVE", emailVerifiedAt: new Date() } }),
      db.user.create({ data: { email: `codb-odrv-${tag}@example.test`, role: "DRIVER", status: "ACTIVE", emailVerifiedAt: new Date() } }),
      db.user.create({ data: { email: `codb-adm-${tag}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE", emailVerifiedAt: new Date() } }),
      db.user.create({ data: { email: `codb-cus-${tag}@example.test`, role: "CUSTOMER", status: "ACTIVE", emailVerifiedAt: new Date() } }),
    ]);
    driverUserId = dUser.id;
    otherDriverUserId = odUser.id;
    adminId = admin.id;
    customerId = cust.id;
    driverUser = { id: dUser.id, email: dUser.email, name: "COD Driver", role: "DRIVER", status: "ACTIVE" };
    adminUser = { id: admin.id, email: admin.email, name: "COD Admin", role: "SUPER_ADMIN", status: "ACTIVE" };

    const [drv] = await Promise.all([
      db.driverProfile.create({ data: { userId: dUser.id, driverCode: `CODB1${tag}`.slice(0, 20), status: "ACTIVE", active: true, cashLimitAmount: new Prisma.Decimal("1000.00") } }),
      db.driverProfile.create({ data: { userId: odUser.id, driverCode: `CODB2${tag}`.slice(0, 20), status: "ACTIVE", active: true, cashLimitAmount: new Prisma.Decimal("1000.00") } }),
    ]);
    driverProfileId = drv.id;

    const prev = await db.systemSetting.findUnique({ where: { key: "client_cash_deposit_bank" }, select: { value: true } });
    bankPrevious = prev?.value ?? null;
    bankExisted = Boolean(prev);
    await db.systemSetting.upsert({
      where: { key: "client_cash_deposit_bank" },
      create: {
        key: "client_cash_deposit_bank",
        label: "Isolated COD Bank",
        type: "JSON",
        value: { bankName: "FNB", accountName: "KT Couriers", accountNumber: "620000001", branchCode: "250655", referenceHint: "ORDER-SAST", expectedVersion: 1, handoverEnabled: false },
      },
      update: {
        value: { bankName: "FNB", accountName: "KT Couriers", accountNumber: "620000001", branchCode: "250655", referenceHint: "ORDER-SAST", expectedVersion: 1, handoverEnabled: false },
      },
    });
  });

  afterAll(async () => {
    try {
      if (createdBatchIds.length) {
        await db.driverCashRemittanceAllocation.deleteMany({ where: { batchId: { in: createdBatchIds } } });
        await db.driverCashRemittanceBatch.deleteMany({ where: { id: { in: createdBatchIds } } });
      }
      if (bankExisted) {
        await db.systemSetting.update({ where: { key: "client_cash_deposit_bank" }, data: { value: bankPrevious as Prisma.InputJsonValue } });
      } else {
        await db.systemSetting.deleteMany({ where: { key: "client_cash_deposit_bank" } });
      }
    } finally {
      await db.$disconnect();
    }
  });

  async function seedPaidDepositCodOrder(suffix: string, total = "249.00", assignAccepted = true, qa?: { customerId: string; driverProfileId: string }) {
    const orderCustomerId = qa?.customerId ?? customerId;
    const orderDriverId = qa?.driverProfileId ?? driverProfileId;
    const split = new Prisma.Decimal(total).mul("0.5").toDecimalPlaces(2).toFixed(2);
    const cash = new Prisma.Decimal(total).sub(split).toFixed(2);
    const order = await db.order.create({
      data: {
        orderNumber: `KT-CODB-${tag}-${suffix}`,
        source: "CUSTOMER",
        status: "CONFIRMED",
        deliveryType: "SAME_DAY",
        currency: "ZAR",
        customerId: orderCustomerId,
        isQaAcceptance: Boolean(qa),
      },
    });
    createdOrderIds.push(order.id);
    if (assignAccepted) {
      await db.$transaction(async (tx) => {
        await tx.orderAssignment.create({
          data: {
            orderId: order.id,
            driverProfileId: orderDriverId,
            status: "ACCEPTED",
            activeOrderGuard: order.id,
            assignedByAdminId: adminId,
            assignedAt: new Date(),
            acceptedAt: new Date(),
          },
        });
        await tx.order.update({
          where: { id: order.id },
          data: { currentDriverProfileId: orderDriverId, status: "IN_TRANSIT" },
        });
      });
    }
    const payment = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('p2-codb-platform'))`;
      const sandbox = qa ? await ensureQaPlatformSandboxAccountsInTx(tx) : null;
      const pw = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" }, tx);
      const cashClearing = sandbox?.cashClearing ?? await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }, tx);
      const held = sandbox?.fundsHeld ?? await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }, tx);
      const p = await tx.payment.create({
        data: {
          publicReference: `PAY-CODB-${tag}-${suffix}`,
          userId: orderCustomerId,
          isQaAcceptance: Boolean(qa),
          orderId: order.id,
          subjectType: "COURIER_ORDER",
          provider: "PAYSTACK",
          purpose: "ORDER",
          status: "CREATED",
          amount: split,
          currency: "ZAR",
          creationIdempotencyKey: `idem-codb-${tag}-${suffix}`,
          creationRequestHash: createHash("sha256").update(`hash-codb-${tag}-${suffix}`).digest("hex"),
        },
      });
      const att = await tx.paymentAttempt.create({
        data: {
          paymentId: p.id,
          attemptNumber: 1,
          publicReference: `pat_${createHash("sha256").update(`att-${tag}-${suffix}`).digest("hex").slice(0, 24)}`,
          idempotencyKey: `att-codb-${tag}-${suffix}`,
          requestHash: createHash("sha256").update(`atth-codb-${tag}-${suffix}`).digest("hex"),
          provider: "PAYSTACK",
          merchantReference: `mrc_codb_${tag}_${suffix}`,
          providerReference: `ps_codb_${tag}_${suffix}`,
          status: "SUCCEEDED",
          amount: split,
          currency: "ZAR",
          startedAt: new Date(),
          providerConfirmedAt: new Date(),
          completedAt: new Date(),
        },
      });
      const j = await postLedgerJournalWithinTransaction(tx, {
        idempotencyKey: `codb-dep-${tag}-${suffix}`,
        type: "EXTERNAL_PAYMENT_RECEIPT",
        currency: "ZAR",
        correlationId: p.publicReference,
        sourceReference: `PAYSTACK:${att.merchantReference}`,
        actor: { kind: "SYSTEM" },
        entries: [
          { accountId: cashClearing.id, direction: "DEBIT", amount: split, lineCode: "PAYSTACK_CLEARING" },
          { accountId: held.id, direction: "CREDIT", amount: split, lineCode: "CUSTOMER_FUNDS_HELD" },
        ],
      });
      await tx.payment.update({
        where: { id: p.id },
        data: {
          status: "SUCCEEDED",
          latestAttemptNumber: 1,
          successfulAttemptId: att.id,
          successLedgerJournalId: j.id,
          providerConfirmedAt: new Date(),
          succeededAt: new Date(),
          reconciliationStatus: "RESOLVED",
          metadata: { verifiedVia: "PAYSTACK_VERIFY_API" },
          version: 1,
        },
      });
      await tx.cashOnDelivery.create({
        data: {
          publicReference: `COD-B-${tag}-${suffix}`.toUpperCase(),
          orderId: order.id,
          paymentId: p.id,
          policyMode: "DEPOSIT_PLUS_COD",
          authoritativePayable: total,
          digitalRequired: split,
          digitalPaid: split,
          cashObligation: cash,
          isQaAcceptance: Boolean(qa),
          status: "READY_FOR_COLLECTION",
        },
      });
      return p;
    });
    return { order, payment, split, cash };
  }

  async function seedSlipProof(suffix: string, ownerDriverProfileId = driverProfileId, ownerUserId = driverUserId) {
    const media = await db.privateMediaObject.create({
      data: {
        publicReference: `PMO-${randomUUID()}`,
        ownerType: "DRIVER",
        ownerId: ownerDriverProfileId,
        purpose: "DRIVER_CASH_DEPOSIT_RECEIPT",
        status: "READY",
        storageProvider: "local",
        storageKey: `codb-slip-${tag}-${suffix}.pdf`,
        originalFileName: `slip-${suffix}.pdf`,
        declaredMimeType: "application/pdf",
        detectedMimeType: "application/pdf",
        byteSize: 2048,
        checksum: randomUUID().replaceAll("-", "").padEnd(64, "a").slice(0, 64),
        createdByUserId: ownerUserId,
      },
    });
    createdMediaIds.push(media.id);
    return media;
  }

  it("enforces FULL_COD retirement, blocks R900+R124.50 at R1000 cap, and clears 2-order R249 collection across partial & final multi-order SAST remittances", async () => {
    expect(() => assertSelectedPaymentMode("FULL_COD", "DEPOSIT_PLUS_COD")).toThrow(/discontinued/);

    const o1 = await seedPaidDepositCodOrder("01", "249.00");
    const o2 = await seedPaidDepositCodOrder("02", "249.00");
    expect(o1.split).toBe("124.50");
    expect(o1.cash).toBe("124.50");

    // Collect cash on both R124.50 orders (total = R249.00 in driver custody)
    await recordCashCollection({ orderId: o1.order.id, collectorDriverId: driverProfileId, actorUserId: driverUserId, amount: "124.50", operationId: `col1-${tag}` });
    await recordCashCollection({ orderId: o2.order.id, collectorDriverId: driverProfileId, actorUserId: driverUserId, amount: "124.50", operationId: `col2-${tag}` });
    expect((await driverCashSummary(driverUserId)).totals.held).toBe("249.00");
    await expect(db.$transaction(tx => assertCashReadyForDeliveryWithinTransaction(tx, o1.order.id, driverProfileId))).resolves.toBeUndefined();
    expect(await getCourierPaymentReadiness(o1.order.id, db)).toMatchObject({ status: "CASH_COLLECTED", cashDue: "0.00", amount: "249.00" });
    expect(await describeCourierOrderPaymentSplitFromDb(db, o1.order.id)).toMatchObject({ cashDueZar: "0.00", cashCollectedZar: "124.50" });

    // Verify R900 held + R124.50 new COD assignment is DENIED at R1000 limit
    const largeHold = await seedPaidDepositCodOrder("03-hold", "1302.00"); // R651.00 cash
    await recordCashCollection({ orderId: largeHold.order.id, collectorDriverId: driverProfileId, actorUserId: driverUserId, amount: "651.00", operationId: `col3-${tag}` });
    expect((await driverCashSummary(driverUserId)).totals.held).toBe("900.00");
    const extraCod = await seedPaidDepositCodOrder("04-over", "249.00", false);
    await expect(
      db.$transaction((tx) => assertDriverCashCapacityForAssignment(tx, driverProfileId, extraCod.order.id)),
    ).rejects.toMatchObject({ code: "DRIVER_CASH_LIMIT_EXCEEDED", held: "900.00", requested: "124.50", limit: "1000.00" });

    // Multi-order batch remittance rejections: sum mismatch, duplicate order, wrong driver
    const slip1 = await seedSlipProof("slip1");
    await expect(
      submitDriverRemittanceBatch(driverUserId, {
        totalAmount: "150.00",
        bankReference: "SAST-BATCH-01",
        depositDate: "2026-12-02",
        privateMediaReference: slip1.publicReference,
        operationId: `batch1-${tag}-badsum`,
        allocations: [
          { orderId: o1.order.id, amount: "100.00" },
          { orderId: o2.order.id, amount: "49.00" },
        ],
      }),
    ).rejects.toMatchObject({ code: "BATCH_SUM_MISMATCH" });

    await expect(
      submitDriverRemittanceBatch(driverUserId, {
        totalAmount: "200.00",
        bankReference: "SAST-BATCH-01",
        depositDate: "2026-12-02",
        privateMediaReference: slip1.publicReference,
        operationId: `batch1-${tag}-dup`,
        allocations: [
          { orderId: o1.order.id, amount: "100.00" },
          { orderId: o1.order.id, amount: "100.00" },
        ],
      }),
    ).rejects.toMatchObject({ code: "BATCH_DUPLICATE_ORDER" });

    await expect(
      submitDriverRemittanceBatch(otherDriverUserId, {
        totalAmount: "100.00",
        bankReference: "SAST-BATCH-OTHER",
        depositDate: "2026-12-02",
        privateMediaReference: slip1.publicReference,
        operationId: `batch1-${tag}-other`,
        allocations: [{ orderId: o1.order.id, amount: "100.00" }],
      }),
    ).rejects.toMatchObject({ code: "DEPOSIT_PROOF_NOT_VERIFIED" });

    // Partial multi-order remittance: R100 on Order 1 + R50 on Order 2 = R150.00
    const batch1 = await submitDriverRemittanceBatch(driverUserId, {
      totalAmount: "150.00",
      bankReference: "SAST-BATCH-01",
      depositDate: "2026-12-02",
      privateMediaReference: slip1.publicReference,
      operationId: `batch1-${tag}-valid`,
      allocations: [
        { orderId: o1.order.id, amount: "100.00" },
        { orderId: o2.order.id, amount: "50.00" },
      ],
    });
    createdBatchIds.push(batch1.id);
    expect(batch1.status).toBe("PENDING");
    expect((await driverCashSummary(driverUserId)).totals.held).toBe("900.00"); // Upload alone never clears ledger

    // Replay same operationId succeeds identically; proof reuse across batch or single deposit is blocked
    const batch1Replay = await submitDriverRemittanceBatch(driverUserId, {
      totalAmount: "150.00",
      bankReference: "SAST-BATCH-01",
      depositDate: "2026-12-02",
      privateMediaReference: slip1.publicReference,
      operationId: `batch1-${tag}-valid`,
      allocations: [
        { orderId: o1.order.id, amount: "100.00" },
        { orderId: o2.order.id, amount: "50.00" },
      ],
    });
    expect(batch1Replay.replayed).toBe(true);

    await expect(
      submitDriverRemittanceBatch(driverUserId, {
        totalAmount: "20.00",
        bankReference: "SAST-REUSE",
        depositDate: "2026-12-02",
        privateMediaReference: slip1.publicReference,
        operationId: `batch2-${tag}-reuse`,
        allocations: [{ orderId: o1.order.id, amount: "20.00" }],
      }),
    ).rejects.toMatchObject({ code: "DEPOSIT_PROOF_REUSED" });

    await expect(
      submitDriverDeposit(driverUserId, {
        orderId: largeHold.order.id,
        amount: "651.00",
        bankReference: "SINGLE-REUSE",
        privateMediaReference: slip1.publicReference,
        operationId: `single-${tag}-reuse`,
      }),
    ).rejects.toMatchObject({ code: "DEPOSIT_PROOF_REUSED" });

    // A fresh upload ID must not permit the same deposit slip to be credited again.
    const copiedSlip = await seedSlipProof("slip1-copy");
    await db.privateMediaObject.update({ where: { id: copiedSlip.id }, data: { checksum: slip1.checksum } });
    await expect(submitDriverDeposit(driverUserId, {
      orderId: largeHold.order.id,
      amount: "651.00",
      bankReference: "SINGLE-REUPLOADED-SLIP",
      privateMediaReference: copiedSlip.publicReference,
      operationId: `single-${tag}-duplicate-bytes`,
    })).rejects.toMatchObject({ code: "DEPOSIT_PROOF_REUSED" });

    // Self-review denied if same user holds permission (driverUser blocked by permission & owner rule)
    await expect(
      reviewDriverRemittanceBatch(driverUser, batch1.id, {
        decision: "CONFIRM",
        note: "Self approval must fail",
        bankReceiptVerified: true,
      }),
    ).rejects.toMatchObject({ code: "CASH_REVIEW_FORBIDDEN" });

    // Admin confirms partial batch -> held drops by R150 (900 -> 750), o1 & o2 remain COLLECTED with R24.50 & R74.50 balance
    const rev1 = await reviewDriverRemittanceBatch(adminUser, batch1.id, {
      decision: "CONFIRM",
      note: "Verified R150 partial multi-order FNB bank deposit.",
      bankReceiptVerified: true,
    });
    expect(rev1).toMatchObject({ status: "CONFIRMED", totalAmount: "150.00", appliedAllocations: 2 });
    expect((await driverCashSummary(driverUserId)).totals.held).toBe("750.00");

    const [cod1Mid, cod2Mid] = await Promise.all([
      db.cashOnDelivery.findUniqueOrThrow({ where: { orderId: o1.order.id } }),
      db.cashOnDelivery.findUniqueOrThrow({ where: { orderId: o2.order.id } }),
    ]);
    expect(cod1Mid.status).toBe("COLLECTED");
    expect(cod1Mid.cashReconciled.toFixed(2)).toBe("100.00");
    expect(cod2Mid.status).toBe("COLLECTED");
    expect(cod2Mid.cashReconciled.toFixed(2)).toBe("50.00");
    expect(await db.cashOnDeliveryReconciliation.count({ where: { cashOnDeliveryId: { in: [cod1Mid.id, cod2Mid.id] } } })).toBe(0);

    // Final settlement batch clearing remaining R24.50 + R74.50 = R99.00 (+ R651.00 on largeHold = R750.00 total)
    const slip2 = await seedSlipProof("slip2");
    await expect(
      submitDriverRemittanceBatch(driverUserId, {
        totalAmount: "25.00",
        bankReference: "SAST-OVER",
        depositDate: "2026-12-02",
        privateMediaReference: slip2.publicReference,
        operationId: `batch2-${tag}-over`,
        allocations: [{ orderId: o1.order.id, amount: "25.00" }],
      }),
    ).rejects.toMatchObject({ code: "DEPOSIT_OVER_ALLOCATION" });

    const batch2 = await submitDriverRemittanceBatch(driverUserId, {
      totalAmount: "750.00",
      bankReference: "SAST-BATCH-02",
      depositDate: "2026-12-02",
      privateMediaReference: slip2.publicReference,
      operationId: `batch2-${tag}-final`,
      allocations: [
        { orderId: o1.order.id, amount: "24.50" },
        { orderId: o2.order.id, amount: "74.50" },
        { orderId: largeHold.order.id, amount: "651.00" },
      ],
    });
    createdBatchIds.push(batch2.id);
    const rev2 = await reviewDriverRemittanceBatch(adminUser, batch2.id, {
      decision: "CONFIRM",
      note: "Verified R750 final clearing deposit across 3 collected COD orders.",
      bankReceiptVerified: true,
    });
    expect(rev2).toMatchObject({ status: "CONFIRMED", totalAmount: "750.00", appliedAllocations: 3 });

    const [cod1Done, cod2Done, cod3Done, summaryDone, driverBatches, adminBatches] = await Promise.all([
      db.cashOnDelivery.findUniqueOrThrow({ where: { orderId: o1.order.id } }),
      db.cashOnDelivery.findUniqueOrThrow({ where: { orderId: o2.order.id } }),
      db.cashOnDelivery.findUniqueOrThrow({ where: { orderId: largeHold.order.id } }),
      driverCashSummary(driverUserId),
      listDriverRemittanceBatches(driverUserId),
      listCashRemittanceBatches(adminUser),
    ]);
    expect(cod1Done.status).toBe("RECONCILED");
    expect(cod1Done.cashReconciled.toFixed(2)).toBe("124.50");
    expect(cod2Done.status).toBe("RECONCILED");
    expect(cod2Done.cashReconciled.toFixed(2)).toBe("124.50");
    expect(cod3Done.status).toBe("RECONCILED");
    expect(cod3Done.cashReconciled.toFixed(2)).toBe("651.00");
    expect(summaryDone.totals.held).toBe("0.00");
    expect(driverBatches).toHaveLength(2);
    expect(adminBatches.some((b) => b.id === batch2.id)).toBe(true);
    expect(await db.cashOnDeliveryReconciliation.count({ where: { cashOnDeliveryId: { in: [cod1Done.id, cod2Done.id, cod3Done.id] } } })).toBe(3);
    const finalReceipt = await db.cashOnDeliveryReconciliation.findFirstOrThrow({ where: { cashOnDeliveryId: cod1Done.id } });
    expect(finalReceipt.expectedAmount.toFixed(2)).toBe("24.50");
    expect(finalReceipt.receivedAmount.toFixed(2)).toBe("24.50");
    await expect(assertMarketplaceCashJournals(db, cod1Done)).resolves.toBeUndefined();
    await expect(assertMarketplaceCashJournals(db, cod3Done)).resolves.toBeUndefined();

    // Extra COD assignment now succeeds below R1000 cap once held cleared!
    await expect(
      db.$transaction((tx) => assertDriverCashCapacityForAssignment(tx, driverProfileId, extraCod.order.id)),
    ).resolves.toBeUndefined();
  });

  it("accepts real isolated QA cash custody in the POD guard, readiness and delayed notifications without touching commercial funds", async () => {
    const [customer, driverUser] = await Promise.all([
      db.user.create({ data: { email: `codb-qa-cus-${tag}@example.test`, role: "CUSTOMER", status: "ACTIVE", emailVerifiedAt: new Date(), isQaAcceptance: true } }),
      db.user.create({ data: { email: `codb-qa-drv-${tag}@example.test`, role: "DRIVER", status: "ACTIVE", emailVerifiedAt: new Date(), isQaAcceptance: true } }),
    ]);
    const driver = await db.driverProfile.create({ data: { userId: driverUser.id, driverCode: `CODBQA${tag}`.slice(0, 20), status: "ACTIVE", active: true, isQaAcceptance: true, cashLimitAmount: new Prisma.Decimal("1000.00") } });
    const commercialHeld = await db.ledgerAccount.findUniqueOrThrow({ where: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR" } });
    const seeded = await seedPaidDepositCodOrder("qa", "115.00", true, { customerId: customer.id, driverProfileId: driver.id });
    expect(await getCourierPaymentReadiness(seeded.order.id, db)).toMatchObject({ status: "DEPOSIT_PAID_CASH_DUE", cashDue: "57.50" });
    const operationId = `qa-collect-${tag}`;
    await expect(db.$transaction(tx => assertCashReadyForDeliveryWithinTransaction(tx, seeded.order.id, driver.id))).rejects.toMatchObject({ code: "COD_COLLECTION_REQUIRED" });
    const collected = await recordCashCollection({ orderId: seeded.order.id, collectorDriverId: driver.id, actorUserId: driverUser.id, amount: "57.50", operationId });
    await expect(db.$transaction(tx => assertCashReadyForDeliveryWithinTransaction(tx, seeded.order.id, driver.id))).resolves.toBeUndefined();
    expect(await getCourierPaymentReadiness(seeded.order.id, db)).toMatchObject({ status: "CASH_COLLECTED", amount: "115.00", cashDue: "0.00", dispatchEligible: true });
    const summary = await describeCourierOrderPaymentSplitFromDb(db, seeded.order.id);
    expect(summary).toMatchObject({ cashDueZar: "0.00", cashCollectedZar: "57.50", depositPaidZar: "57.50" });
    expect(summary?.acceptanceBody).not.toContain("cash is due");
    const intent = await db.notificationEventIntent.findUniqueOrThrow({ where: { operationId: `courier-cash:collection:${operationId}` } });
    expect(await db.$transaction(tx => resolveCourierCashPayload(tx, intent))).toMatchObject({ customerUserId: customer.id, amount: "57.50" });
    const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { id: collected.collectionJournalId! }, include: { entries: { include: { account: { include: { wallet: true } } } } } });
    expect(journal.entries.every(entry => entry.account.wallet.isQaIsolated)).toBe(true);
    expect((await db.ledgerAccount.findUniqueOrThrow({ where: { id: commercialHeld.id } })).currentBalance.equals(commercialHeld.currentBalance)).toBe(true);
    // Synthetic inconsistent lane evidence must not be accepted by any reader.
    await db.$transaction(async tx => {
      await tx.order.update({ where: { id: seeded.order.id }, data: { isQaAcceptance: false } });
      await tx.cashOnDelivery.update({ where: { id: collected.id }, data: { isQaAcceptance: false } });
      await expect(assertCashReadyForDeliveryWithinTransaction(tx, seeded.order.id, driver.id)).rejects.toMatchObject({ code: "COD_COLLECTION_REQUIRED" });
      expect(await getCourierPaymentReadiness(seeded.order.id, tx)).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
      await expect(describeCourierOrderPaymentSplitFromDb(tx, seeded.order.id)).resolves.toBeNull();
      await expect(resolveCourierCashPayload(tx, intent)).rejects.toThrow();
      await tx.order.update({ where: { id: seeded.order.id }, data: { isQaAcceptance: true } });
      await tx.cashOnDelivery.update({ where: { id: collected.id }, data: { isQaAcceptance: true } });
    });

    // A verified receipt is required before any money can leave custody.
    await db.cashOnDelivery.update({ where: { id: collected.id }, data: { collectionJournalId: null } });
    await expect(reconcileCashCollection({ orderId: seeded.order.id, actorUserId: adminId, operationId: `qa-invalid-remit-${tag}`, receivedAmount: "57.50" })).rejects.toMatchObject({ code: "COD_NOT_RECONCILABLE" });
    expect((await db.cashOnDelivery.findUniqueOrThrow({ where: { id: collected.id } })).cashReconciled.isZero()).toBe(true);
    await db.cashOnDelivery.update({ where: { id: collected.id }, data: { collectionJournalId: collected.collectionJournalId } });
    const reconciled = await reconcileCashCollection({ orderId: seeded.order.id, actorUserId: adminId, operationId: `qa-remit-${tag}`, receivedAmount: "55.00", evidenceReference: "SYNTHETIC_QA_BANK_RECEIPT" });
    expect(reconciled.status).toBe("UNDER_RECONCILIATION");
    expect(reconciled.remittanceDiscrepancy.toFixed(2)).toBe("2.50");
    await db.cashOnDelivery.update({ where: { id: collected.id }, data: { suspenseJournalId: collected.collectionJournalId } });
    const recovery = { orderId: seeded.order.id, actorUserId: adminId, operationId: `qa-recovery-${tag}`, adjustmentReason: "Synthetic QA remittance recovery", adjustmentType: "RECOVER_FROM_DRIVER" as const, expectedAmount: "2.50", evidenceReference: "SYNTHETIC_QA_RECOVERY_RECEIPT" };
    await expect(adjustCashOnDelivery(recovery)).rejects.toMatchObject({ code: "COD_NOT_ADJUSTABLE" });
    await db.cashOnDelivery.update({ where: { id: collected.id }, data: { suspenseJournalId: reconciled.suspenseJournalId } });
    const adjusted = await adjustCashOnDelivery(recovery);
    expect(adjusted.status).toBe("RECONCILED");
    expect(adjusted.cashReconciled.toFixed(2)).toBe("57.50");
    const collectionAndRemittanceJournals = await db.ledgerJournal.findMany({ where: { correlationId: collected.publicReference }, include: { entries: { include: { account: { include: { wallet: true } } } } } });
    expect(collectionAndRemittanceJournals).toHaveLength(3);
    expect(collectionAndRemittanceJournals.every(journal => journal.entries.every(e => e.account.wallet.isQaIsolated))).toBe(true);

    // The same QA lane must also cover the exceptional uncollected-cash
    // report, independent review and finance clearing. No commercial account
    // may be opened or mutated by a synthetic shortage.
    const [reviewer, resolver] = await Promise.all([
      db.user.create({ data: { email: `codb-qa-reviewer-${tag}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE", emailVerifiedAt: new Date() } }),
      db.user.create({ data: { email: `codb-qa-resolver-${tag}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE", emailVerifiedAt: new Date() } }),
    ]);
    const actor = (u: typeof reviewer): AuthenticatedUser => ({ id: u.id, email: u.email, name: u.name ?? "Disposable finance reviewer", role: "SUPER_ADMIN", status: "ACTIVE" });
    const shortage = await seedPaidDepositCodOrder("qa-shortage", "115.00", true, { customerId: customer.id, driverProfileId: driver.id });
    const assignment = await db.orderAssignment.findFirstOrThrow({ where: { orderId: shortage.order.id, driverProfileId: driver.id, status: "ACCEPTED" } });
    const mediaRef = `PMO-${randomUUID()}`, evidenceRef = `POD-${randomUUID()}`;
    await db.privateMediaObject.create({ data: { publicReference: mediaRef, ownerType: "PROOF_OF_DELIVERY", ownerId: shortage.order.id, purpose: "POD_EVIDENCE", status: "READY", storageProvider: "LOCAL", storageKey: `disposable/${mediaRef}`, originalFileName: "evidence.png", declaredMimeType: "image/png", detectedMimeType: "image/png", byteSize: 12, checksum: "a".repeat(64), createdByUserId: driverUser.id } });
    await db.deliveryProofEvidence.create({ data: { publicReference: evidenceRef, orderId: shortage.order.id, assignmentId: assignment.id, driverProfileId: driver.id, createdByUserId: driverUser.id, storageProvider: "LOCAL", storageReference: mediaRef, contentType: "image/png", byteSize: 12, privateVisibility: true, status: "READY", validatedAt: new Date() } });
    const commercialShortageAccounts = () => db.ledgerAccount.findMany({
      where: { code: { in: [COD_UNCOLLECTED_RECEIVABLE_ACCOUNT_CODE, COD_UNCOLLECTED_SUSPENSE_ACCOUNT_CODE] } },
      select: { id: true, currentBalance: true }, orderBy: { id: "asc" },
    });
    const beforeCommercial = await commercialShortageAccounts();
    await reportCodPhysicalDeliveryException(adminUser, shortage.order.id, { operationId: `qa-report-${tag}`, reason: "Synthetic uncollected QA delivery", evidenceReference: evidenceRef });
    await expect(reviewCodPhysicalDeliveryException(actor(reviewer), shortage.order.id, { operationId: `qa-review-${tag}`, decision: "VERIFY", reason: "Synthetic independently reviewed evidence" })).resolves.toMatchObject({ status: "VERIFIED_CASH_OUTSTANDING", cashOutstanding: "57.50" });
    const open = await db.cashOnDelivery.findUniqueOrThrow({ where: { orderId: shortage.order.id } });
    const shortageJournal = await db.ledgerJournal.findUniqueOrThrow({ where: { id: open.suspenseJournalId! }, include: { entries: { include: { account: { include: { wallet: true } } } } } });
    expect(shortageJournal.entries.every(e => e.account.wallet.isQaIsolated)).toBe(true);
    expect(shortageJournal.entries.map(e => e.account.code).sort()).toEqual([QA_ACCEPTANCE_PLATFORM_ACCOUNTS.codUncollectedReceivableCode, QA_ACCEPTANCE_PLATFORM_ACCOUNTS.codUncollectedSuspenseCode].sort());
    await expect(resolveCodPhysicalDeliveryShortage(actor(resolver), shortage.order.id, { operationId: `qa-resolve-${tag}`, resolution: "RECOVERED", evidenceReference: "SYNTHETIC_TEST_RECEIPT", reason: "Synthetic independently reviewed QA recovery" })).resolves.toMatchObject({ status: "PHYSICAL_DELIVERY_SHORTAGE_RECOVERED", cashOutstanding: "0.00" });
    expect(await commercialShortageAccounts()).toEqual(beforeCommercial);
    const cleared = await db.cashOnDelivery.findUniqueOrThrow({ where: { id: open.id } });
    const clearingJournal = await db.ledgerJournal.findUniqueOrThrow({ where: { id: cleared.adjustmentJournalId! }, include: { entries: { include: { account: { include: { wallet: true } } } } } });
    expect(clearingJournal.entries.every(e => e.account.wallet.isQaIsolated)).toBe(true);
  });

  it("qualifies a delivered KT50 COD parcel only after exact bank reconciliation", async () => {
    const seeded = await seedPaidDepositCodOrder("kt50-settlement", "42.00");
    await recordCashCollection({ orderId: seeded.order.id, collectorDriverId: driverProfileId, actorUserId: driverUserId, amount: seeded.cash, operationId: `kt50-collection-${tag}` });
    // Isolated delivered fixture: this case observes the financial authority,
    // not the separate GPS, OTP and POD transition exercised by driver QA.
    const deliveredAt = new Date(Date.now() - 1000);
    await db.order.update({ where: { id: seeded.order.id }, data: { status: "DELIVERED", priceEstimate: "42.00", statusHistory: { create: { status: "DELIVERED", createdAt: deliveredAt } } } });
    const authority = createPromoterQualificationAuthorities(db);
    expect(await authority.courierOrder(seeded.order.id, customerId)).toBeNull();
    const reconciled = await reconcileCashCollection({ orderId: seeded.order.id, actorUserId: adminId, operationId: `kt50-remittance-${tag}`, receivedAmount: seeded.cash, evidenceReference: "SYNTHETIC_KT50_BANK_RECEIPT" });
    expect(await authority.courierOrder(seeded.order.id, customerId)).toMatchObject({ id: seeded.order.id, paymentId: seeded.payment.id, completedAt: reconciled.reconciledAt });
    const original = reconciled.reconciliationJournalId;
    await db.cashOnDelivery.update({ where: { id: reconciled.id }, data: { reconciliationJournalId: null } });
    expect(await authority.courierOrder(seeded.order.id, customerId)).toBeNull();
    await db.cashOnDelivery.update({ where: { id: reconciled.id }, data: { reconciliationJournalId: original } });
  });

});
