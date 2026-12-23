import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";

const fields = {
  id: true, paymentId: true, status: true, publicReference: true, provider: true, updatedAt: true,
} satisfies Prisma.PaymentAttemptSelect;

type Candidate = Prisma.PaymentAttemptGetPayload<{ select: typeof fields }>;

function candidates(threshold: Date, now: Date): Prisma.PaymentAttemptWhereInput {
  return {
    provider: "PAYSTACK",
    updatedAt: { lt: threshold },
    payment: { isNot: { status: "SUCCEEDED", successLedgerJournalId: { not: null } } },
    OR: [
      { status: "UNKNOWN" },
      { status: { in: ["RESERVED", "REQUESTING"] } },
      { status: "PROCESSING" },
      { status: "REQUIRES_ACTION", OR: [{ expiresAt: null }, { expiresAt: { lt: now } }] },
    ],
  };
}

/** A permanently unresolved attempt must not monopolize the oldest page.
 * New work gets first priority. Fill the rest in least-recently checked case
 * order. An attempt may have several open cases but gets one verification. */
export async function paymentScanCandidates(threshold: Date, batchSize: number) {
  const scope = candidates(threshold, new Date());
  const fresh = await prisma.paymentAttempt.findMany({
    where: { ...scope, reconciliationCases: { none: { status: { in: ["OPEN", "MONITORING"] } } } },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: batchSize,
    select: fields,
  });
  if (fresh.length >= batchSize) return fresh;
  const retries = await prisma.paymentReconciliationCase.findMany({
    where: { provider: "PAYSTACK", status: { in: ["OPEN", "MONITORING"] }, attempt: { is: scope } },
    orderBy: [{ lastObservedAt: "asc" }, { id: "asc" }],
    take: batchSize - fresh.length,
    select: { attempt: { select: fields } },
  });
  const unique = new Map(fresh.map(row => [row.id, row]));
  for (const { attempt } of retries) {
    if (attempt) unique.set(attempt.id, attempt);
  }
  return Array.from(unique.values());
}

/** Verify can finish while a webhook settles the payment. Acquire locks in
 * settlement order and recheck before writing history or alerting operators.
 * Only the database decision is retried, never the provider call. */
export async function recordUnsettledPaymentAttempt(attempt: Candidate, threshold: Date) {
  const { openPaymentReconciliationCaseWithinTransaction } = await import("@/lib/services/payment-reconciliation.service");
  return withSerializableRetry(() => prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${attempt.paymentId} FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PaymentAttempt" WHERE "id" = ${attempt.id} FOR UPDATE`);
    const current = await tx.paymentAttempt.findFirst({
      where: { ...candidates(threshold, new Date()), id: attempt.id, paymentId: attempt.paymentId },
      select: fields,
    });
    if (!current) return false;
    const existing = await tx.paymentReconciliationCase.updateMany({
      where: { paymentId: current.paymentId, attemptId: current.id, provider: "PAYSTACK", status: { in: ["OPEN", "MONITORING"] } },
      data: { lastObservedAt: new Date(), observationCount: { increment: 1 } },
    });
    if (existing.count === 0) {
      await openPaymentReconciliationCaseWithinTransaction(tx, {
        paymentId: current.paymentId, attemptId: current.id,
        reason: "STALE_PROCESSING_ATTEMPT", provider: "PAYSTACK",
        safeEvidence: { attemptReference: current.publicReference, observedStatus: current.status },
      });
    }
    return true;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
