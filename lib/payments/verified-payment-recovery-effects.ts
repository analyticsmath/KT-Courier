import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { hasRecoveredDownstreamReceipt } from "./verified-parcel-receipt";
import { openPaymentReconciliationCaseWithinTransaction } from "@/lib/services/payment-reconciliation.service";
import type { VerifiedPaymentEvent, VerifiedPaymentEventEffects, VerifiedPaymentEventConsumeOutcome } from "./verified-payment-event-processor.service";

type Subject = Exclude<VerifiedPaymentEvent["subjectType"], "COURIER_ORDER">;
type Candidate = { id: string; subjectType: Subject; successfulAttemptId: string | null };
const incomplete: Record<Subject, Prisma.PaymentWhereInput> = {
  MARKETPLACE_CHECKOUT: { subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: { not: null }, marketplaceOrderId: null },
  SUBSCRIPTION_INVOICE: { subjectType: "SUBSCRIPTION_INVOICE", subscriptionInvoiceId: { not: null }, subscriptionInvoice: { is: { status: "ISSUED" } } },
  MANAGED_MARKETING_REQUEST: { subjectType: "MANAGED_MARKETING_REQUEST", managedMarketingRequestId: { not: null }, managedMarketingBillingEvidence: { is: null } },
};

const completed: Record<Subject, Prisma.PaymentWhereInput> = {
  MARKETPLACE_CHECKOUT: { marketplaceOrderId: { not: null }, marketplaceOrderSubject: { isNot: null } },
  SUBSCRIPTION_INVOICE: { subscriptionInvoice: { is: { status: "PAID" } }, SubscriptionInvoiceSettlement: { is: { status: "SETTLED" } } },
  MANAGED_MARKETING_REQUEST: { managedMarketingBillingEvidence: { isNot: null } },
};

export function verifiedRecoveryCandidatesWhere(subjects?: readonly VerifiedPaymentEvent["subjectType"][]): Prisma.PaymentWhereInput {
  return {
    provider: "PAYSTACK", status: "SUCCEEDED", reconciliationStatus: "RESOLVED", isQaAcceptance: false, qaAcceptanceRunId: null,
    successLedgerJournalId: { not: null }, successfulAttemptId: { not: null }, successWebhookEventId: null,
    successfulAttempt: { is: { provider: "PAYSTACK", providerEnvironment: "PRODUCTION", status: "SUCCEEDED" } },
    statusHistory: { some: { reasonCode: "PAYSTACK_VERIFY_API_CONFIRMED", actorType: "PROVIDER", toStatus: "SUCCEEDED" } },
    OR: (Object.keys(incomplete) as Subject[]).filter(subject => !subjects || subjects.includes(subject)).map(subject => incomplete[subject]),
  };
}

export async function listVerifiedRecoveryCandidates(db: Pick<Prisma.TransactionClient, "payment">, limit: number, subjects?: readonly VerifiedPaymentEvent["subjectType"][]): Promise<Candidate[]> {
  if (limit <= 0) return [];
  const rows = await db.payment.findMany({ where: verifiedRecoveryCandidatesWhere(subjects), select: { id: true, subjectType: true, successfulAttemptId: true }, orderBy: [{ succeededAt: "asc" }, { id: "asc" }], take: Math.min(limit, 500) });
  return rows.filter((row): row is Candidate => row.subjectType !== "COURIER_ORDER");
}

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
