import type { Prisma } from "@prisma/client";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { isPaystackPaymentContextBound } from "./providers/paystack/paystack-environment-policy";
import { isCanonicalExternalPaymentReceipt } from "./canonical-external-receipt";

export const recoveredPaymentReceiptInclude = {
  successfulAttempt: true,
  statusHistory: {
    where: { reasonCode: "PAYSTACK_VERIFY_API_CONFIRMED", actorType: "PROVIDER", toStatus: "SUCCEEDED" },
    take: 2,
  },
  successLedgerJournal: {
    include: { reversalJournal: { select: { id: true } }, entries: { include: { account: { select: { code: true, purpose: true, category: true } } } } },
  },
} satisfies Prisma.PaymentInclude;

type Receipt = Prisma.PaymentGetPayload<{ include: typeof recoveredPaymentReceiptInclude }>;

function fields(value: Prisma.JsonValue) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/** The caller holds the payment lock. Never substitute a recovery marker for
 * an invalid webhook or treat a sandbox receipt as customer funds. */
export async function hasRecoveredParcelReceipt(tx: Prisma.TransactionClient, paymentId: string) {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: recoveredPaymentReceiptInclude });
  return payment !== null && matchesRecoveredParcelReceipt(payment);
}

export async function hasRecoveredMarketplaceReceipt(tx: Prisma.TransactionClient, paymentId: string) {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: recoveredPaymentReceiptInclude });
  return payment !== null && matchesRecoveredMarketplaceReceipt(payment);
}

export function matchesRecoveredParcelReceipt(p: Receipt): boolean {
  return p.subjectType === "COURIER_ORDER" && Boolean(p.orderId) && matchesRecoveredReceipt(p);
}

export function matchesRecoveredMarketplaceReceipt(p: Receipt): boolean {
  return p.subjectType === "MARKETPLACE_CHECKOUT" && Boolean(p.marketplaceCheckoutId) && Boolean(p.marketplaceOrderId) && !p.orderId && matchesRecoveredReceipt(p);
}

/** Validate the canonical recovery receipt even if a signed webhook arrived later. */
export async function hasVerifiedRecoveryReceiptForNotification(tx: Prisma.TransactionClient, paymentId: string, historyId: string) {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: recoveredPaymentReceiptInclude });
  if (!payment || payment.statusHistory[0]?.id !== historyId) return false;
  // A verified capture and successful fulfilment are different facts.
  // A downstream application failure may hold the service for review, but
  // must not suppress the customer's already-proven payment confirmation.
  // Do not make this exception for disputes, conflicting provider evidence
  // or an unapplied/unknown reconciliation state.
  let onlyApplicationFailure = false;
  if (payment.reconciliationStatus === "REQUIRED") {
    const cases = await tx.paymentReconciliationCase.findMany({
      where: { paymentId, status: { in: ["OPEN", "MONITORING"] } },
      select: { reason: true, provider: true, attemptId: true },
    });
    onlyApplicationFailure = cases.length > 0 && cases.every(c => c.reason === "APPLICATION_FAILURE_AFTER_VERIFICATION" &&
      c.provider === "PAYSTACK" && c.attemptId === payment.successfulAttemptId);
  }
  return matchesRecoveredReceipt(payment, true, onlyApplicationFailure);
}

/** A successful provider API response must have a complete immutable receipt
 * before a background worker may deliver a paid non-parcel service. Unlike
 * loyalty evidence, marketplace finalization must not require an order to
 * have already been created. */
export async function hasRecoveredDownstreamReceipt(tx: Prisma.TransactionClient, paymentId: string, subject: "MARKETPLACE_CHECKOUT" | "SUBSCRIPTION_INVOICE" | "MANAGED_MARKETING_REQUEST") {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: recoveredPaymentReceiptInclude });
  if (!payment || payment.subjectType !== subject || payment.orderId || !matchesRecoveredReceipt(payment)) return false;
  if (subject === "MARKETPLACE_CHECKOUT") return payment.purpose === "ORDER" && Boolean(payment.marketplaceCheckoutId) && !payment.subscriptionInvoiceId && !payment.managedMarketingRequestId;
  if (subject === "SUBSCRIPTION_INVOICE") return isSubscriptionReceiptSubject(payment);
  return payment.purpose === "AD_PURCHASE" && Boolean(payment.managedMarketingRequestId) && !payment.marketplaceCheckoutId && !payment.marketplaceOrderId && !payment.subscriptionInvoiceId;
}

/** Marketplace fulfilment uses the same immutable Verify evidence as recovery,
 * including for explicitly isolated QA and non-production payment flows. The
 * production-only rewards/refunds/notification predicates remain unchanged. */
export function matchesMarketplaceVerifyFundingReceipt(payment: unknown): boolean {
  const p = payment as Receipt | null;
  if (!p || p.subjectType !== "MARKETPLACE_CHECKOUT" || p.purpose !== "ORDER" ||
      !p.marketplaceCheckoutId || p.orderId || p.subscriptionInvoiceId || p.managedMarketingRequestId) return false;
  return matchesContextBoundFundingReceipt(p);
}

function isSubscriptionReceiptSubject(p: Receipt): boolean {
  // Both initial and renewal invoice writers use ORDER. SUBSCRIPTION is
  // also a valid purpose for the same exclusively bound invoice subject.
  return p.subjectType === "SUBSCRIPTION_INVOICE" && ["ORDER", "SUBSCRIPTION"].includes(p.purpose) &&
    Boolean(p.subscriptionInvoiceId && p.userId) && !p.orderId && !p.marketplaceCheckoutId &&
    !p.marketplaceOrderId && !p.managedMarketingRequestId;
}

/** Recurring activation transfers commercial held funds, so QA-isolated
 * money may never authorize this path. Local sandbox evidence remains scoped
 * to non-production runtime by the existing Paystack environment policy. */
export function matchesSubscriptionVerifyFundingReceipt(payment: unknown): boolean {
  const p = payment as Receipt | null;
  return Boolean(p && !p.isQaAcceptance && !p.qaAcceptanceRunId && isSubscriptionReceiptSubject(p) && matchesContextBoundFundingReceipt(p));
}

function matchesContextBoundFundingReceipt(p: Receipt): boolean {
  const productionRuntime = classifyRuntimeEnvironment().runtime === "production";
  const environment = p.successfulAttempt?.providerEnvironment ?? (productionRuntime ? null : "SANDBOX");
  if (!isPaystackPaymentContextBound({
    attemptEnvironment: p.successfulAttempt?.providerEnvironment, credentialEnvironment: environment,
    isQaAcceptance: p.isQaAcceptance, qaAcceptanceRunId: p.qaAcceptanceRunId, productionRuntime,
  })) return false;
  return matchesRecoveredReceipt(p, false, false, true);
}

function matchesRecoveredReceipt(p: Receipt, allowWebhookBackfill = false, allowApplicationReconciliation = false, allowContextBoundFunding = false): boolean {
  const a = p.successfulAttempt;
  const j = p.successLedgerJournal;
  const h = p.statusHistory?.[0];
  if ((!allowContextBoundFunding && (p.isQaAcceptance || p.qaAcceptanceRunId)) ||
      p.provider !== "PAYSTACK" || p.status !== "SUCCEEDED" || p.currency !== "ZAR" ||
      !p.providerConfirmedAt || !p.succeededAt || (p.reconciliationStatus !== "RESOLVED" && !allowApplicationReconciliation) ||
      (!allowWebhookBackfill && p.successWebhookEventId) || fields(p.metadata)?.verifiedVia !== "PAYSTACK_VERIFY_API" ||
      !a || a.id !== p.successfulAttemptId || a.paymentId !== p.id || a.provider !== p.provider ||
      (!allowContextBoundFunding && a.providerEnvironment !== "PRODUCTION") || a.status !== "SUCCEEDED" || a.providerStatusCode !== "success" ||
      !a.providerConfirmedAt || !a.completedAt || !a.merchantReference || !a.providerReference ||
      !a.amount.equals(p.amount) || a.currency !== p.currency ||
      !j || j.reversalOfJournalId || j.reversalJournal || j.id !== p.successLedgerJournalId || j.type !== "EXTERNAL_PAYMENT_RECEIPT" ||
      j.correlationId !== p.publicReference || j.currency !== p.currency ||
      j.sourceReference !== `paystack:payment:${p.publicReference}:complete`.toUpperCase() ||
      !j.totalCredits.equals(p.amount) || !j.totalDebits.equals(p.amount) ||
      p.statusHistory?.length !== 1 || !h || h.paymentId !== p.id || h.attemptId !== a.id ||
      h.reasonCode !== "PAYSTACK_VERIFY_API_CONFIRMED" || h.actorType !== "PROVIDER" || h.toStatus !== "SUCCEEDED") return false;

  const receipt = fields(j.metadata);
  const history = fields(h.metadata);
  const providerId = history?.providerPaymentId;
  return typeof providerId === "string" && /^[1-9]\d*$/.test(providerId) &&
    (a.providerReference === providerId || a.providerReference === a.merchantReference) &&
    history?.ledgerJournalReference === j.reference &&
    receipt?.providerPaymentId === providerId && receipt.provider === p.provider &&
    receipt.paymentReference === p.publicReference &&
    receipt.attemptReference === (a.publicReference ?? `attempt-${a.attemptNumber}`) &&
    receipt.webhookEventReference === `verify:${a.merchantReference}` &&
    isCanonicalExternalPaymentReceipt({ amount: p.amount, entries: j.entries, isQaIsolated: Boolean(p.isQaAcceptance) });
}
