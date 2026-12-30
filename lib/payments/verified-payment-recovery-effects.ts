import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { hasRecoveredDownstreamReceipt } from "./verified-parcel-receipt";
import { openPaymentReconciliationCaseWithinTransaction } from "@/lib/services/payment-reconciliation.service";
import type { VerifiedPaymentEventEffects, VerifiedPaymentEventConsumeOutcome } from "./verified-payment-event-processor.service";

import { verifiedRecoveryCandidatesWhere, type Candidate } from "./verified-payment-work";
export { verifiedRecoveryCandidatesWhere, listVerifiedRecoveryCandidates } from "./verified-payment-work";

type Subject = Candidate["subjectType"];
const completed: Record<Subject, Prisma.PaymentWhereInput> = {
  MARKETPLACE_CHECKOUT: { marketplaceOrderId: { not: null }, marketplaceOrderSubject: { isNot: null } },
  SUBSCRIPTION_INVOICE: { subscriptionInvoice: { is: { status: "PAID" } }, SubscriptionInvoiceSettlement: { is: { status: "SETTLED" } } },
  MANAGED_MARKETING_REQUEST: { managedMarketingBillingEvidence: { isNot: null } },
};

/** The receipt is already committed. Never create a synthetic webhook or
 * another financial receipt. Effects each own their canonical idempotency
 * keys. A signed event arriving concurrently may safely take over dispatch. */
export async function consumeVerifiedRecoveryEffect(candidate: Candidate, effects: VerifiedPaymentEventEffects, database = prisma): Promise<VerifiedPaymentEventConsumeOutcome> {
  const { id, subjectType, successfulAttemptId } = candidate;
  const where = { ...verifiedRecoveryCandidatesWhere([subjectType]), id, successfulAttemptId };
  if (!await database.payment.findFirst({ where, select: { id: true } })) return "SKIPPED";
  try {
    if (!await database.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} FOR UPDATE`;
      if (!await tx.payment.findFirst({ where, select: { id: true } })) return false;
      return hasRecoveredDownstreamReceipt(tx, id, subjectType);
    })) {
      // A signed webhook may have arrived while taking the lock. If the row
      // remains a candidate but proof is invalid, expose reconciliation.
      if (!await database.payment.findFirst({ where, select: { id: true } })) return "SKIPPED";
      throw new Error("INVALID_RECOVERY_RECEIPT");
    }
    if (subjectType === "MARKETPLACE_CHECKOUT") await effects.finalizeMarketplacePayment(id);
    else if (subjectType === "SUBSCRIPTION_INVOICE") await effects.activateSubscriptionPayment(id);
    else await effects.recognizeManagedMarketingRevenue(id);
    // Void hooks may hold a service for review, so inspect the canonical
    // postcondition rather than declaring success merely because they returned.
    if (!await database.payment.findFirst({ where: { id, ...completed[subjectType] }, select: { id: true } })) throw new Error("RECOVERY_EFFECT_INCOMPLETE");
    return subjectType === "MARKETPLACE_CHECKOUT" ? "MARKETPLACE_FINALIZED" : subjectType === "SUBSCRIPTION_INVOICE" ? "SUBSCRIPTION_ACTIVATED" : "MANAGED_MARKETING_RECOGNIZED";
  } catch {
    return database.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} FOR UPDATE`;
      // Never overwrite a concurrent successful effect or a newly signed
      // webhook; its existing consumer owns the reconciliation decision.
      if (!await tx.payment.findFirst({ where, select: { id: true } })) return "SKIPPED";
      await openPaymentReconciliationCaseWithinTransaction(tx, {
        paymentId: id, attemptId: successfulAttemptId, reason: "APPLICATION_FAILURE_AFTER_VERIFICATION", provider: "PAYSTACK",
        safeEvidence: { source: "PAYSTACK_VERIFY_API_RECOVERY", subjectType },
      });
      await tx.payment.update({ where: { id }, data: { reconciliationStatus: "REQUIRED" } });
      return "RECONCILIATION_REQUIRED";
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}
