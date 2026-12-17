import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import {
  emitAdminAlertNonBlocking,
  recordAdminAlertIntentInTx,
  type AdminAlertEventInput,
} from "@/lib/notifications/admin-alert-dispatch.service";

export type AdjustLoyaltyInput = Readonly<{
  customerUserId: string;
  deltaPoints: bigint;
  reason: string;
  actorUserId: string;
  operationId?: string;
}>;

type LoyaltyAdjustmentReceipt = {
  customerUserId: string;
  availablePoints: string;
  debtPoints: string;
  lifetimeEarnedPoints: string;
  lifetimeReversedPoints: string;
  version: number;
};

export async function adjustCustomerLoyaltyPoints(input: AdjustLoyaltyInput) {
  if (!input.customerUserId || !input.actorUserId) {
    throw new Error("Customer user ID and admin actor user ID are required.");
  }
  if (!input.reason || input.reason.trim().length < 5) {
    throw new Error("A valid reason of at least 5 characters is required for loyalty adjustment.");
  }
  if (input.reason.trim().length > 500 || input.deltaPoints > 999999999n || input.deltaPoints < -999999999n) {
    throw new Error("Loyalty adjustment exceeds permitted input bounds.");
  }
  if (input.deltaPoints === 0n) {
    throw new Error("Delta points must be nonzero.");
  }

  let pendingAlert: AdminAlertEventInput | null = null;
  const result = await withLedgerRetry(() =>
    prisma.$transaction(
      async (tx) => {
        pendingAlert = null;
        const customer = await tx.user.findUnique({
          where: { id: input.customerUserId },
          select: { id: true, role: true, status: true },
        });
        if (!customer || customer.role !== "CUSTOMER" || customer.status !== "ACTIVE") {
          throw new Error("Active customer account is required for loyalty adjustment.");
        }

        // Serializable transactions serialize competing updates to the same
        // loyalty account. A repeated operation returns its original audit receipt.
        if (input.operationId) {
          const prior = await tx.adminActivityLog.findFirst({
            where: { actorUserId: input.actorUserId, entityType: "CustomerLoyaltyAccount",
              entityId: input.customerUserId, action: "UPDATE",
              metadata: { path: ["operationId"], equals: input.operationId } },
            select: { metadata: true },
          });
          if (prior) {
            const meta = prior.metadata as Record<string, unknown>;
            if (meta.deltaPoints !== input.deltaPoints.toString() || meta.reason !== input.reason.trim()) {
              throw new Error("LOYALTY_OPERATION_CONFLICT");
            }
            const receipt = meta.receipt;
            if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
              throw new Error("LOYALTY_OPERATION_RECEIPT_INVALID");
            }
            return { ...(receipt as LoyaltyAdjustmentReceipt), replayed: true };
          }
        }

        const account =
          (await tx.customerLoyaltyAccount.findUnique({
            where: { userId: input.customerUserId },
          })) ??
          (await tx.customerLoyaltyAccount.create({
            data: { userId: input.customerUserId },
          }));

        let available = account.availablePoints;
        let debt = account.debtPoints;
        let lifetimeEarned = account.lifetimeEarnedPoints;
        let lifetimeReversed = account.lifetimeReversedPoints;

        if (input.deltaPoints > 0n) {
          const added = input.deltaPoints;
          lifetimeEarned += added;
          if (debt > 0n) {
            const repaid = debt < added ? debt : added;
            debt -= repaid;
            available += added - repaid;
          } else {
            available += added;
          }
        } else {
          const deducted = -input.deltaPoints;
          lifetimeReversed += deducted;
          if (available >= deducted) {
            available -= deducted;
          } else {
            const remaining = deducted - available;
            available = 0n;
            debt += remaining;
          }
        }

        const updated = await tx.customerLoyaltyAccount.update({
          where: { userId: input.customerUserId },
          data: {
            availablePoints: available,
            debtPoints: debt,
            lifetimeEarnedPoints: lifetimeEarned,
            lifetimeReversedPoints: lifetimeReversed,
            version: { increment: 1 },
          },
        });

        const receipt: LoyaltyAdjustmentReceipt = {
          customerUserId: input.customerUserId,
          availablePoints: updated.availablePoints.toString(),
          debtPoints: updated.debtPoints.toString(),
          lifetimeEarnedPoints: updated.lifetimeEarnedPoints.toString(),
          lifetimeReversedPoints: updated.lifetimeReversedPoints.toString(),
          version: updated.version,
        };
        await tx.adminActivityLog.create({
          data: {
            actorUserId: input.actorUserId,
            entityType: "CustomerLoyaltyAccount",
            entityId: input.customerUserId,
            action: "UPDATE",
            message: `Admin loyalty adjustment: ${input.reason.trim()}`,
            metadata: {
              deltaPoints: input.deltaPoints.toString(),
              availablePointsBefore: account.availablePoints.toString(),
              availablePointsAfter: available.toString(),
              debtPointsBefore: account.debtPoints.toString(),
              debtPointsAfter: debt.toString(),
              reason: input.reason.trim(),
              ...(input.operationId ? { operationId: input.operationId, receipt } : {}),
            },
          },
        });

        pendingAlert = {
          eventType: "LOYALTY_ADJUSTED",
          aggregateReference: `loyalty-adj:${input.customerUserId}:v${updated.version}`,
          adminPath: "/admin/users",
          title: `Loyalty points adjusted (${input.deltaPoints > 0n ? "+" : ""}${input.deltaPoints.toString()} pts)`,
          summary: `Admin loyalty adjustment applied (${input.reason.trim()}). Balance now ${updated.availablePoints.toString()} pts.`,
          metadata: {
            customerUserId: input.customerUserId,
            actorUserId: input.actorUserId,
            deltaPoints: input.deltaPoints.toString(),
            availablePointsAfter: updated.availablePoints.toString(),
            version: updated.version,
            source: "ADMIN_ADJUSTMENT",
          },
        };
        await recordAdminAlertIntentInTx(tx, pendingAlert);

        return { ...receipt, replayed: false };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10_000 },
    ),
  );
  if (pendingAlert) {
    void emitAdminAlertNonBlocking(pendingAlert);
  }
  return result;
}
