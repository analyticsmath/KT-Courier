import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

// Keep worker discovery and dry runs independent of the handlers that post
// money, activate subscriptions or finalise a marketplace order.
export const VERIFIED_PAYMENT_EVENT_TYPE = "PAYMENT_SUCCEEDED_VERIFIED" as const;
export const VERIFIED_PAYMENT_EVENT_CONSUMER = "PAYMENT_SUCCESS_DISPATCH_V1" as const;

export type VerifiedPaymentEvent = Readonly<{
  id: string;
  publicReference: string;
  eventIdentity: string;
  paymentId: string;
  successfulAttemptId: string;
  webhookEventId: string;
  subjectType: "COURIER_ORDER" | "MARKETPLACE_CHECKOUT" | "SUBSCRIPTION_INVOICE" | "MANAGED_MARKETING_REQUEST";
}>;

export async function listSignedCandidates(
  database: Pick<Prisma.TransactionClient, "paymentVerifiedEventIntent">,
  limit: number,
  subjectTypes?: readonly VerifiedPaymentEvent["subjectType"][],
): Promise<VerifiedPaymentEvent[]> {
  const bounded = Math.max(1, Math.min(limit, 500));
  return database.paymentVerifiedEventIntent.findMany({
    where: {
      eventType: VERIFIED_PAYMENT_EVENT_TYPE,
      ...(subjectTypes?.length ? { subjectType: { in: [...subjectTypes] } } : {}),
      deliveries: { none: { consumer: VERIFIED_PAYMENT_EVENT_CONSUMER, status: { in: ["COMPLETED", "RECONCILIATION_REQUIRED"] } } },
    },
    select: { id: true, publicReference: true, eventIdentity: true, paymentId: true, successfulAttemptId: true, webhookEventId: true, subjectType: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: bounded,
  });
}

type Subject = Exclude<VerifiedPaymentEvent["subjectType"], "COURIER_ORDER">;
export type Candidate = { id: string; subjectType: Subject; successfulAttemptId: string | null };
const incomplete: Record<Subject, Prisma.PaymentWhereInput> = {
  MARKETPLACE_CHECKOUT: { subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: { not: null }, marketplaceOrderId: null },
  SUBSCRIPTION_INVOICE: { subjectType: "SUBSCRIPTION_INVOICE", subscriptionInvoiceId: { not: null }, subscriptionInvoice: { is: { status: "ISSUED" } } },
  MANAGED_MARKETING_REQUEST: { subjectType: "MANAGED_MARKETING_REQUEST", managedMarketingRequestId: { not: null }, managedMarketingBillingEvidence: { is: null } },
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

/** Read-only inventory includes both signed webhook and authenticated Verify
 * API receipt work, so the production worker wakes for either source. */
export async function countVerifiedPaymentWork(limit: number, subjectTypes?: readonly VerifiedPaymentEvent["subjectType"][]): Promise<number> {
  const signed = await listSignedCandidates(prisma, limit, subjectTypes);
  const recovered = await listVerifiedRecoveryCandidates(prisma, limit - signed.length, subjectTypes);
  return signed.length + recovered.length;
}
