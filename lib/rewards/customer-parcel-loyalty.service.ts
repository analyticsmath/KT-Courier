import { hasRecoveredMarketplaceReceipt, hasRecoveredParcelReceipt } from "@/lib/payments/verified-parcel-receipt";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { loadCustomerRewardPolicy } from "@/lib/rewards/customer-reward-configuration";
import {
  centsToZar, earnedCustomerPoints, remainingEligibleCustomerLoyaltyCents,
} from "@/lib/rewards/customer-reward-policy";
import { reconcileLoyaltyPointBalance } from "@/lib/rewards/customer-loyalty-reconciliation";
import { isMarketplaceLoyaltyFulfilled } from "@/lib/rewards/marketplace-loyalty-completion";
import { isCanonicalCustomerPaymentReceipt } from "@/lib/rewards/customer-financial-evidence";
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
    const userRows = await tx.$queryRaw<Array<{id:string}>>(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${customerUserId} FOR UPDATE`);
    if (userRows.length !== 1) throw new Error("Customer loyalty owner is not valid.");
    const customer = await tx.user.findUniqueOrThrow({
      where: { id: customerUserId }, select: { role: true, status: true, isQaAcceptance: true },
    });
    if (customer.role !== "CUSTOMER" || customer.status !== "ACTIVE") throw new Error("Customer loyalty owner is not eligible.");
    if (customer.isQaAcceptance) throw new Error("QA_ISOLATION_COMMERCIAL_LOYALTY_FORBIDDEN");

    const paymentRows = await tx.$queryRaw<Array<{id:string}>>(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} FOR UPDATE`);
    if (paymentRows.length !== 1) throw new Error("Payment evidence is unavailable.");
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: {
        order: true,
        marketplaceOrder: true,
        marketplaceCheckout: true,
        successWebhookEvent: true,
        successLedgerJournal: {
          include: { entries: { include: { account: { select: { code: true, purpose: true, category: true } } } } },
        },
        successfulAttempt: true,
      },
    });

    // QA sources must never create or modify real customer loyalty accounts.
    // Check every associated entity independently, not just the payment flag:
    // mixed or partially migrated namespaces also fail closed.
    const sources = [payment, payment.order, payment.marketplaceOrder, payment.marketplaceCheckout];
    if (sources.some(source => source && (source.isQaAcceptance || source.qaAcceptanceRunId != null))) {
      throw new Error("QA_ISOLATION_COMMERCIAL_LOYALTY_FORBIDDEN");
    }

    let vatAmount: Prisma.Decimal;
    let completed = false;
    let originalOrderReference = "UNKNOWN";
    let targetUpdatedAt = payment.updatedAt;

    if (payment.subjectType === "COURIER_ORDER") {
      if (!payment.order
        || payment.order.customerId !== customerUserId || payment.order.id !== payment.orderId
        || payment.currency !== "ZAR") throw new Error("Parcel payment ownership evidence is invalid.");

      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${payment.order.id} FOR UPDATE`);
      const order = await tx.order.findUniqueOrThrow({
        where: { id: payment.order.id }, select: { status: true, pricingTaxAmount: true, updatedAt: true },
      });
      if (!order.pricingTaxAmount) throw new Error("Original parcel tax snapshot is missing.");
      vatAmount = order.pricingTaxAmount;
      completed = order.status === "DELIVERED" || order.status === "COMPLETED";
      originalOrderReference = payment.order.orderNumber;
      targetUpdatedAt = order.updatedAt;
    } else if (payment.subjectType === "MARKETPLACE_CHECKOUT") {
      const marketplaceCustId = payment.marketplaceOrder?.customerUserId ?? payment.marketplaceCheckout?.customerUserId;
      if (!payment.marketplaceOrder
        || marketplaceCustId !== customerUserId
        || payment.currency !== "ZAR") throw new Error("Marketplace payment ownership evidence is invalid.");

      const lines = await tx.marketplaceOrderLine.findMany({
        where: { marketplaceStoreOrder: { marketplaceOrderId: payment.marketplaceOrder.id } },
        select: { includedTaxAmount: true },
      });
      vatAmount = lines.reduce(
        (total, line) => total.plus(line.includedTaxAmount ?? new Prisma.Decimal(0)),
        new Prisma.Decimal(0),
      );
      // The payment, parent order and every store group are read under the
      // same transaction; confirmation alone is not completion.
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceOrder" WHERE "id" = ${payment.marketplaceOrder.id} FOR UPDATE`);
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceStoreOrder" WHERE "marketplaceOrderId" = ${payment.marketplaceOrder.id} ORDER BY "id" FOR UPDATE`);
      const order = await tx.marketplaceOrder.findUniqueOrThrow({
        where: { id: payment.marketplaceOrder.id },
        select: { status: true, cashRequired: true, publicReference: true, createdAt: true, storeOrders: {
          select: { status: true, derivedStatus: true, financialResolutionStatus: true, operationalScope: true,
            history: { orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } } },
        } },
      });
      completed = isMarketplaceLoyaltyFulfilled({ orderStatus: order.status, cashRequired: order.cashRequired, groups: order.storeOrders });
      originalOrderReference = order.publicReference;
      targetUpdatedAt = order.storeOrders.reduce((latest, group) => {
        const at = group.history[0]?.createdAt;
        return at && at > latest ? at : latest;
      }, order.createdAt);
    } else {
      throw new Error("Payment subject type is not eligible for customer loyalty points.");
    }

    const journal = payment.successLedgerJournal;
    const webhook = payment.successWebhookEvent;
    const totalEntryAmount = (direction: "DEBIT" | "CREDIT") => journal?.entries
      .filter(entry => entry.direction === direction)
      .reduce((total, entry) => total.plus(entry.amount), new Prisma.Decimal(0)) ?? new Prisma.Decimal(0);
    // Only full-value clearing-to-held receipts can produce loyalty. A
    // partial or rerouted held credit is not provider-funding evidence.
    const hasCanonicalFunding = journal
      ? isCanonicalCustomerPaymentReceipt({ amount: payment.amount, entries: journal.entries })
      : false;
    const attempt = payment.successfulAttempt;
    const verifiedReceipt = webhook
      ? webhook.paymentId === paymentId && webhook.processingStatus === "APPLIED" &&
        webhook.provider === payment.provider && webhook.sourceAddressVerified &&
        webhook.signatureVerified && webhook.merchantVerified && webhook.amountVerified &&
        webhook.providerDataVerified && webhook.merchantReference === attempt?.merchantReference
      : payment.provider === "PAYSTACK" && !payment.successWebhookEventId && (
        payment.subjectType === "COURIER_ORDER" ? await hasRecoveredParcelReceipt(tx, paymentId) :
        payment.subjectType === "MARKETPLACE_CHECKOUT" && await hasRecoveredMarketplaceReceipt(tx, paymentId)
      );
    if (payment.status !== "SUCCEEDED" || !payment.providerConfirmedAt || !payment.succeededAt
      || !journal || journal.type !== "EXTERNAL_PAYMENT_RECEIPT"
      || journal.currency !== payment.currency || journal.correlationId !== payment.publicReference
      || !journal.totalDebits.equals(payment.amount) || !journal.totalCredits.equals(payment.amount)
      || !totalEntryAmount("DEBIT").equals(payment.amount) || !totalEntryAmount("CREDIT").equals(payment.amount)
      || !hasCanonicalFunding
      || !verifiedReceipt || payment.reconciliationStatus === "REQUIRED"
      || !attempt || attempt.paymentId !== paymentId || attempt.status !== "SUCCEEDED"
      || attempt.provider !== payment.provider || !attempt.amount.equals(payment.amount)
      || attempt.currency !== payment.currency) {
      throw new Error("Verified payment, immutable ledger receipt or tax evidence is incomplete.");
    }

    // Includes refund reservations so an in-flight refund does not temporarily
    // create redeemable points; replay after refund confirmation/release.
    const refunded = payment.totalRefundedAmount.add(payment.totalRefundReservedAmount);
    const prior = await tx.customerLoyaltyEarning.findUnique({ where: { paymentId } });
    if (prior && prior.userId !== customerUserId) throw new Error("Loyalty source belongs to a different customer.");
    const pointsPerZar = prior?.pointsPerZar ?? (await loadCustomerRewardPolicy(tx)).pointsPerZar;
    const expected = earnedCustomerPoints({
      providerPaidZar: payment.amount.toFixed(2),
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
        providerPaidZar: payment.amount.toFixed(2),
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
        digitalPaidZar: payment.amount.toFixed(2),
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

