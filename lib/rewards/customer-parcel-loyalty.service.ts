import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { readCustomerRewardEvidenceInTx } from "@/lib/rewards/customer-reward-evidence.service";
import { loadCustomerRewardPolicy } from "@/lib/rewards/customer-reward-configuration";
import {
  centsToZar, earnedCustomerPoints, remainingEligibleCustomerLoyaltyCents,
} from "@/lib/rewards/customer-reward-policy";
import { reconcileLoyaltyPointBalance } from "@/lib/rewards/customer-loyalty-reconciliation";
import {
  emitAdminAlertNonBlocking,
  recordAdminAlertIntentInTx,
  type AdminAlertEventInput,
} from "@/lib/notifications/admin-alert-dispatch.service";

/** Reconcile trusted, completed parcel payments into NON-MONETARY points.
 * Caller supplies identifiers only; money, refund, webhook and ledger
 * evidence are resolved and locked in PostgreSQL, never accepted from HTTP.
 * This does not authorize wallet credits or points redemption.
 */
export async function reconcileCompletedParcelLoyalty(customerUserId: string, paymentId: string) {
  if (!customerUserId || !paymentId) throw new Error("Loyalty reconciliation requires verified source IDs.");
  let pendingAlert: AdminAlertEventInput | null = null;
  const result = await withLedgerRetry(() => prisma.$transaction(async tx => {
    pendingAlert = null;
    const { payment, completed, verifiedCashAmount, originalOrderReference, targetUpdatedAt, externalDigitalAmount, walletPaidAmount, externalPaidAmount, externalVatAmount: vatAmount, externalRefundedAmount, externalReservedRefundAmount } = await readCustomerRewardEvidenceInTx(tx, customerUserId, paymentId);

    // Includes refund reservations so an in-flight refund does not temporarily
    // create redeemable points; replay after refund confirmation/release.
    const refunded = externalRefundedAmount.add(externalReservedRefundAmount);
    const prior = await tx.customerLoyaltyEarning.findUnique({ where: { paymentId } });
    if (prior && prior.userId !== customerUserId) throw new Error("Loyalty source belongs to a different customer.");
    const pointsPerZar = prior?.pointsPerZar ?? (await loadCustomerRewardPolicy(tx)).pointsPerZar;
    const expected = earnedCustomerPoints({
      providerPaidZar: externalPaidAmount.toFixed(2),
      vatZar: vatAmount.toFixed(2),
      refundedProviderZar: refunded.toFixed(2),
      paymentVerified: true, orderCompleted: completed, pointsPerZar,
    });
    if (expected > 9223372036854775807n) throw new Error("Loyalty award exceeds BIGINT range.");

    const account = await tx.customerLoyaltyAccount.findUnique({ where: { userId: customerUserId } });
    if (!prior && expected === 0n) return { status: "NOT_ELIGIBLE" as const, recognizedPoints: "0", availablePoints: (account?.availablePoints ?? 0n).toString(), debtPoints: (account?.debtPoints ?? 0n).toString(), revision: 0 };
    if (prior && prior.recognizedPoints === expected) {
      // The batch selects sources newer than the earning. If a source update
      // does not change points, record that it was examined so it cannot
      // indefinitely occupy the front of every subsequent bounded scan.
      // Locks on the payment and order are held until this update commits.
      if (payment.updatedAt > prior.updatedAt || targetUpdatedAt > prior.updatedAt) {
        await tx.customerLoyaltyEarning.update({ where: { paymentId }, data: { updatedAt: new Date() } });
      }
      return { status: "REPLAYED" as const, recognizedPoints: expected.toString(), availablePoints: (account?.availablePoints ?? 0n).toString(), debtPoints: (account?.debtPoints ?? 0n).toString(), revision: prior.revision };
    }
    const current = account ?? await tx.customerLoyaltyAccount.create({ data: { userId: customerUserId } });
    const next = reconcileLoyaltyPointBalance({
      balance: {
        availablePoints: current.availablePoints, debtPoints: current.debtPoints,
        lifetimeEarnedPoints: current.lifetimeEarnedPoints, lifetimeReversedPoints: current.lifetimeReversedPoints,
      },
      previouslyRecognizedPoints: prior?.recognizedPoints ?? 0n,
      recomputedRecognizedPoints: expected,
    });
    const revision = (prior?.revision ?? 0) + 1;
    const data = {
      recognizedPoints: expected, pointsPerZar,
      eligibleBasisAmount: new Prisma.Decimal(centsToZar(remainingEligibleCustomerLoyaltyCents({
        providerPaidZar: externalPaidAmount.toFixed(2),
        vatZar: vatAmount.toFixed(2),
        refundedProviderZar: refunded.toFixed(2),
      }))),
      vatAmount, refundedAmount: refunded, revision,
    };
    if (prior) await tx.customerLoyaltyEarning.update({ where: { paymentId }, data });
    else await tx.customerLoyaltyEarning.create({ data: { paymentId, userId: customerUserId, ...data } });
    await tx.customerLoyaltyAccount.update({
      where: { userId: customerUserId }, data: {
        availablePoints: next.availablePoints, debtPoints: next.debtPoints,
        lifetimeEarnedPoints: next.lifetimeEarnedPoints,
        lifetimeReversedPoints: next.lifetimeReversedPoints,
        version: { increment: 1 },
      },
    });
    await tx.customerLoyaltyMovement.create({ data: {
      userId: customerUserId, paymentId, revision, deltaPoints: next.deltaPoints,
      availablePointsAfter: next.availablePoints, debtPointsAfter: next.debtPoints,
      policySnapshot: {
        pointsPerZar, verifiedPaymentReference: payment.publicReference,
        originalOrderReference,
        digitalPaidZar: externalDigitalAmount.toFixed(2),
        walletPaidZar: walletPaidAmount.toFixed(2),
        verifiedCashZar: verifiedCashAmount.toFixed(2),
        vatZar: vatAmount.toFixed(2),
        settledOrReservedRefundZar: refunded.toFixed(2), completed,
      },
    } });
    if (next.deltaPoints !== 0n) {
      pendingAlert = {
        eventType: "LOYALTY_ADJUSTED",
        aggregateReference: `loyalty-earn:${paymentId}:r${revision}`,
        adminPath: "/admin/users",
        title: `Parcel loyalty ${next.deltaPoints > 0n ? "awarded" : "adjusted"} (${next.deltaPoints > 0n ? "+" : ""}${next.deltaPoints.toString()} pts)`,
        summary: `Verified parcel payment ${payment.publicReference} reconciled loyalty points (balance ${next.availablePoints.toString()} pts).`,
        metadata: {
          customerUserId,
          paymentId,
          paymentPublicReference: payment.publicReference,
          originalOrderReference: originalOrderReference ?? null,
          deltaPoints: next.deltaPoints.toString(),
          availablePointsAfter: next.availablePoints.toString(),
          revision,
          source: "VERIFIED_PARCEL_EARNING",
        },
      };
      await recordAdminAlertIntentInTx(tx, pendingAlert);
    }
    return {
      status: next.deltaPoints > 0n ? "AWARDED" as const : "REVERSED" as const,
      recognizedPoints: expected.toString(),
      availablePoints: next.availablePoints.toString(),
      debtPoints: next.debtPoints.toString(), revision,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10_000 }));
  if (pendingAlert) {
    void emitAdminAlertNonBlocking(pendingAlert);
  }
  return result;
}

export const reconcileCompletedOrderLoyalty = reconcileCompletedParcelLoyalty;

