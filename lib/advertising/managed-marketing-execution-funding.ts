import { Prisma } from "@prisma/client";

// Ledger posting normalizes the complete source key, including the namespace.
// Normalize the expected key only. A malformed stored source must never match.
export function managedMarketingRevenueSource(requestReference: string): string {
  return `mm_revenue:${requestReference}`.toUpperCase();
}

const journalFields = {
  id: true, reference: true, correlationId: true, sourceReference: true, currency: true, type: true,
  totalDebits: true, totalCredits: true, reversalOfJournalId: true, reversalJournal: { select: { id: true } },
} as const;

// Reports and execution must agree after a hold, refund or journal reversal.
// Limit the reporting projection to the facts needed to validate the receipt.
export const marketingFundingSelection = {
  grossAmount: true, revenueAmount: true, taxAmount: true, currency: true,
  request: { select: {
    id: true, requesterUserId: true, publicReference: true, paymentReference: true, ledgerJournalId: true,
    priceSnapshot: true, taxSnapshot: true, currency: true,
  } },
  payment: { select: {
    id: true, publicReference: true, managedMarketingRequestId: true, userId: true, subjectType: true, purpose: true,
    status: true, provider: true, isQaAcceptance: true, qaAcceptanceRunId: true, succeededAt: true,
    providerConfirmedAt: true, reconciliationStatus: true, currency: true, amount: true, successLedgerJournalId: true,
    successfulAttempt: { select: { status: true, paymentId: true, provider: true, amount: true, currency: true } },
    refunds: { select: { status: true } },
  } },
  receiptLedgerJournal: { select: journalFields },
  revenueLedgerJournal: { select: journalFields },
} satisfies Prisma.ManagedMarketingBillingEvidenceSelect;

type FundingEvidence = Prisma.ManagedMarketingBillingEvidenceGetPayload<{ select: typeof marketingFundingSelection }>;

/** A recognized billing record is not, by itself, permission to publish after
 * a refund, reversal or reconciliation hold. This check runs inside the same
 * transaction as the schedule/run/resume transition. */
export async function hasManagedMarketingExecutionFunding(tx: Prisma.TransactionClient, requestId: string): Promise<boolean> {
  // The payment verification and recognition services lock this same row.
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Payment" WHERE "managedMarketingRequestId" = ${requestId} FOR UPDATE`;
  if (locked.length !== 1) return false;
  const evidence = await tx.managedMarketingBillingEvidence.findUnique({
    where: { managedMarketingRequestId: requestId },
    select: marketingFundingSelection,
  });
  return isCurrentMarketingFunding(evidence, requestId, locked[0].id);
}

export function isCurrentMarketingFunding(
  evidence: FundingEvidence | null, requestId: string, paymentId: string | undefined,
): boolean {
  if (!evidence) return false;
  const { request, payment, receiptLedgerJournal: receipt, revenueLedgerJournal: revenue } = evidence;
  const tax = request.priceSnapshot.mul(request.taxSnapshot).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const gross = request.priceSnapshot.add(tax);
  return request.id === requestId && payment.id === paymentId &&
    payment.managedMarketingRequestId === requestId && Boolean(payment.userId) && payment.userId === request.requesterUserId &&
    payment.subjectType === "MANAGED_MARKETING_REQUEST" && payment.purpose === "AD_PURCHASE" &&
    payment.status === "SUCCEEDED" && payment.provider === "PAYSTACK" &&
    !payment.isQaAcceptance && !payment.qaAcceptanceRunId &&
    Boolean(payment.succeededAt && payment.providerConfirmedAt) &&
    ["CLEAR", "RESOLVED"].includes(payment.reconciliationStatus) &&
    payment.successfulAttempt?.status === "SUCCEEDED" && payment.successfulAttempt.paymentId === payment.id &&
    payment.successfulAttempt.provider === payment.provider && payment.successfulAttempt.amount.equals(gross) &&
    payment.successfulAttempt.currency === "ZAR" &&
    !payment.refunds.some(refund => !["REJECTED", "CANCELLED"].includes(refund.status)) &&
    payment.currency === "ZAR" && request.currency === "ZAR" && evidence.currency === "ZAR" &&
    payment.amount.equals(gross) && evidence.grossAmount.equals(gross) &&
    evidence.revenueAmount.equals(request.priceSnapshot) && evidence.taxAmount.equals(tax) &&
    payment.successLedgerJournalId === receipt.id && request.paymentReference === payment.publicReference &&
    request.ledgerJournalId === revenue.id && receipt.id !== revenue.id &&
    receipt.currency === "ZAR" && revenue.currency === "ZAR" &&
    receipt.correlationId === payment.publicReference && revenue.correlationId === payment.publicReference &&
    revenue.sourceReference === managedMarketingRevenueSource(request.publicReference) &&
    receipt.type === "EXTERNAL_PAYMENT_RECEIPT" && revenue.type === "ACCOUNT_TRANSFER" &&
    receipt.totalDebits.equals(gross) && receipt.totalCredits.equals(gross) &&
    revenue.totalDebits.equals(gross) && revenue.totalCredits.equals(gross) &&
    !receipt.reversalOfJournalId && !receipt.reversalJournal &&
    !revenue.reversalOfJournalId && !revenue.reversalJournal;
}
