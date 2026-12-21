import { hasRecoveredMarketplaceReceipt, hasRecoveredParcelReceipt } from "@/lib/payments/verified-parcel-receipt";
import { Prisma } from "@prisma/client";
import { isMarketplaceLoyaltyFulfilled } from "@/lib/rewards/marketplace-loyalty-completion";
import { isCanonicalCustomerPaymentReceipt } from "@/lib/rewards/customer-financial-evidence";

/** Shared trusted, locked completion and receipt evidence. Never accepts an
 * amount, completion state or customer identity from a browser. */
export async function readCustomerRewardEvidenceInTx(tx: Prisma.TransactionClient, customerUserId: string, paymentId: string, allowInactive = false) {
  const userRows = await tx.$queryRaw<Array<{id:string}>>(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${customerUserId} FOR UPDATE`);
  if (userRows.length !== 1) throw new Error("Customer loyalty owner is not valid.");
  const customer = await tx.user.findUniqueOrThrow({
    where: { id: customerUserId }, select: { role: true, status: true, isQaAcceptance: true },
  });
  if (customer.role !== "CUSTOMER" || (customer.status !== "ACTIVE" && !allowInactive)) throw new Error("Customer loyalty owner is not eligible.");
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

  return { payment, vatAmount, completed, originalOrderReference, targetUpdatedAt };
}
