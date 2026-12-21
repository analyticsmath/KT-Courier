import { hasRecoveredMarketplaceReceipt, hasRecoveredParcelReceipt } from "@/lib/payments/verified-parcel-receipt";
import { Prisma } from "@prisma/client";
import { isMarketplaceLoyaltyFulfilled } from "@/lib/rewards/marketplace-loyalty-completion";
import { verifiedCustomerCashInTx, verifiedMarketplaceCustomerCashInTx } from "./customer-cash-evidence";
import { verifiedFullWalletReceipt } from "@/lib/payments/verified-full-wallet-receipt";
import { verifiedSplitWalletReceipt } from "@/lib/payments/verified-split-wallet-receipt";
import { allocateExternalRewardVat } from "@/lib/rewards/customer-reward-policy";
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
      order: { include: { cashOnDelivery: true } },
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

  if (payment.userId !== customerUserId) throw new Error("Customer payment ownership evidence is invalid.");
  let vatAmount: Prisma.Decimal;
  let expectedDigital: Prisma.Decimal | null = null;
  let expectedCash = new Prisma.Decimal(0);
  let walletSubject: { id: string; reference: string; ownerType: "CUSTOMER"; ownerId: string } | null = null;
  let completed = false;
  let verifiedCashAmount = new Prisma.Decimal(0);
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
    expectedCash = payment.order.cashOnDelivery?.cashObligation ?? new Prisma.Decimal(0);
    expectedDigital = payment.order.priceEstimate?.minus(expectedCash) ?? null;
    walletSubject = { id: payment.order.id, reference: payment.order.orderNumber, ownerType: "CUSTOMER", ownerId: customerUserId };
    completed = order.status === "DELIVERED" || order.status === "COMPLETED";
    originalOrderReference = payment.order.orderNumber;
    targetUpdatedAt = order.updatedAt;
    if (payment.order.cashOnDelivery?.cashObligation.gt(0)) {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId"=${payment.order.id} FOR UPDATE`);
      const cash = await tx.cashOnDelivery.findUniqueOrThrow({ where: { orderId: payment.order.id } });
      const total = payment.order.priceEstimate;
      if (!total) throw new Error("Original parcel cash pricing is unavailable.");
      const evidence = await verifiedCustomerCashInTx(tx, {
        cash, payment, orderId: payment.order.id, authoritativeTotal: total,
        digitalRequired: total.minus(cash.cashObligation), cashRequired: cash.cashObligation,
      });
      completed = completed && evidence.complete;
      verifiedCashAmount = evidence.amount;
      if (evidence.updatedAt > targetUpdatedAt) targetUpdatedAt = evidence.updatedAt;
    }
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
      select: { status: true, cashRequired: true, digitalRequired: true, grandTotal: true, publicReference: true, createdAt: true, storeOrders: {
        select: { id: true, status: true, derivedStatus: true, financialResolutionStatus: true, operationalScope: true,
          history: { orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } } },
      } },
    });
    expectedDigital = order.digitalRequired;
    expectedCash = order.cashRequired;
    walletSubject = payment.marketplaceCheckout && payment.marketplaceCheckout.customerUserId === customerUserId
      ? { id: payment.marketplaceCheckout.id, reference: payment.marketplaceCheckout.publicReference, ownerType: "CUSTOMER", ownerId: customerUserId } : null;
    completed = isMarketplaceLoyaltyFulfilled({ orderStatus: order.status, cashRequired: order.cashRequired, groups: order.storeOrders });
    let cashUpdatedAt: Date | null = null;
    if (order.cashRequired.gt(0) && order.storeOrders.length === 1) {
      const evidence = await verifiedMarketplaceCustomerCashInTx(tx, {
        groupId: order.storeOrders[0].id, payment,
        grandTotal: order.grandTotal, digitalRequired: order.digitalRequired, cashRequired: order.cashRequired,
      });
      if (evidence) {
        cashUpdatedAt = evidence.updatedAt;
        verifiedCashAmount = evidence.amount;
        completed = isMarketplaceLoyaltyFulfilled({ orderStatus: order.status, cashRequired: order.cashRequired, groups: order.storeOrders, cashFundingVerified: evidence.complete });
      }
    }
    originalOrderReference = order.publicReference;
    targetUpdatedAt = order.storeOrders.reduce((latest, group) => {
      const at = group.history[0]?.createdAt;
      return at && at > latest ? at : latest;
    }, order.createdAt);
    if (cashUpdatedAt && cashUpdatedAt > targetUpdatedAt) targetUpdatedAt = cashUpdatedAt;
  } else {
    throw new Error("Payment subject type is not eligible for customer loyalty points.");
  }

  const meta = payment.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata) ? payment.metadata : {};
  const walletOnly = payment.provider === "MANUAL" && meta.walletSettled === true;
  let walletPaidAmount = new Prisma.Decimal(0);
  if (walletOnly) {
    if (!walletSubject || !expectedDigital?.eq(payment.amount) || !payment.succeededAt ||
        payment.reconciliationStatus === "REQUIRED" || !await verifiedFullWalletReceipt(tx, payment, walletSubject)) {
      throw new Error("Verified wallet receipt is incomplete.");
    }
    walletPaidAmount = payment.amount;
  } else if (meta.walletSplit === true) {
    const split = await verifiedSplitWalletReceipt(tx, payment);
    if (!split || meta.walletOwnerType !== "CUSTOMER" || meta.walletOwnerId !== customerUserId ||
        !expectedDigital?.eq(payment.amount.plus(split.amount))) throw new Error("Verified split wallet funding is incomplete.");
    walletPaidAmount = split.amount;
  }
  // A full wallet deposit is not card/EFT capture. Preserve cash-only loyalty
  // for real reconciled cash, and never reward the wallet component.
  const externalDigitalAmount = walletOnly ? new Prisma.Decimal(0) : payment.amount;
  const externalPaidAmount = externalDigitalAmount.plus(verifiedCashAmount);
  const fullGross = externalDigitalAmount.plus(walletPaidAmount).plus(expectedCash);
  const externalVatAmount = allocateExternalRewardVat(vatAmount, externalPaidAmount, fullGross);
  const externalRefundedAmount = walletOnly ? new Prisma.Decimal(0) : payment.totalRefundedAmount;
  const externalReservedRefundAmount = walletOnly ? new Prisma.Decimal(0) : payment.totalRefundReservedAmount;

  if (!walletOnly) {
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
      ? webhook.paymentId === paymentId && webhook.attemptId === attempt?.id && webhook.ledgerJournalId === journal?.id && webhook.processingStatus === "APPLIED" &&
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
  }
  return { payment, vatAmount, completed, verifiedCashAmount, originalOrderReference, targetUpdatedAt,
    externalDigitalAmount, walletPaidAmount, externalPaidAmount, externalVatAmount, externalRefundedAmount, externalReservedRefundAmount };
}
