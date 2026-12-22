import { applySubscriptionCancellation } from "./subscription-cancellation.service";
import { createPrismaSubscriptionCancellationRepository } from "./prisma-subscription-lifecycle.repository";
import { canStartSubscriptionCheckout } from "./production-lock";
import { createPaystackRecurringProvider } from "./providers/paystack-recurring-provider";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { enforceGovernedModuleOrFallback } from "@/lib/governance/module-activation";
import { assertSubscriptionsProductionReady, resolveSubscriptionsGovernedReady } from "./production-lock";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { createPrismaSubscriptionRenewalLifecycleRepository, prepareSubscriptionRenewalPayment } from "./subscription-renewal-lifecycle.service";

/** Prepares due immutable invoices and dispatches only newly fenced platform-scheduled debits. */
export async function runSubscriptionRenewalBatch({ limit = 50, now = new Date() }: { limit?: number; now?: Date } = {}) {
  await enforceGovernedModuleOrFallback(
    () => resolveSubscriptionsGovernedReady(),
    () => assertSubscriptionsProductionReady("RECURRING_CHARGE"),
  );
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isFinite(now.getTime())) throw new Error("Invalid subscription renewal batch parameters.");
  const cancellations = await prisma.subscriptionContract.findMany({
    where: { status: "CANCELLATION_SCHEDULED", cancellationEffectiveAt: { lte: now },
      paymentAuthority: { mode: "PLATFORM_SCHEDULED_TOKEN" },
      reconciliationCases: { none: { caseKey: { startsWith: "subscription-effective-cancel:" }, status: { in: ["OPEN", "MONITORING"] } } },
    },
    select: { id: true, publicReference: true }, orderBy: [{ cancellationEffectiveAt: "asc" }, { id: "asc" }], take: limit,
  });
  let cancellationFailures = 0;
  let cancellationReconciliations = 0;
  for (const row of cancellations) {
    const operationId = `subscription-effective-cancel:${row.id}`;
    try {
      const outcome = await withSerializableRetry(() => applySubscriptionCancellation(createPrismaSubscriptionCancellationRepository(), { contractReference: row.publicReference, operationId, at: now }));
      if (outcome.outcome !== "RECONCILIATION_REQUIRED") continue;
      throw new Error("Effective cancellation requires reconciliation.");
    } catch {
      // Isolate one malformed legacy contract; never allow it to prevent
      // other cancellations or valid renewal preparation. No provider call
      // is retried blindly, and the failed contract remains visible.
      try {
        const recorded = await prisma.$transaction(async tx => {
          const current = await tx.subscriptionContract.findUnique({ where: { id: row.id }, select: { status: true } });
          if (current?.status !== "CANCELLATION_SCHEDULED") return false;
          await tx.subscriptionReconciliationCase.upsert({ where: { caseKey: operationId },
            create: { publicReference: `subrec_${randomUUID()}`, caseKey: operationId, contractId: row.id,
              reason: "CANCELLATION_PROVIDER_MISMATCH", priority: "HIGH", safeSummary: "Effective cancellation could not be completed. Review the contract and authority.", safeEvidence: { source: "renewal_processor" } },
            update: { status: "OPEN", resolvedAt: null, resolutionCode: null, lastObservedAt: now },
          });
          return true;
        });
        if (recorded) cancellationReconciliations++;
      } catch { cancellationFailures++; }
    }
  }
  const liveReady = await canStartSubscriptionCheckout();
  const rows = await prisma.subscriptionBillingCycle.findMany({ where: { billingDate: { lte: now }, contract: { status: { in: ["ACTIVE", "GRACE", "PAST_DUE"] }, changes: { none: { changeType: "PAYMENT_AUTHORITY_CHANGE", status: "SCHEDULED" } }, ...(!liveReady ? { OR: [{ paymentAuthority: null }, { paymentAuthority: { mode: "PROVIDER_MANAGED_SUBSCRIPTION" as const } }] } : {}) }, OR: [{ status: "SCHEDULED" }, { status: "PAYMENT_PENDING", renewalJob: { status: "PAYMENT_PENDING", attemptCount: 0 }, contract: { paymentAuthority: { mode: "PLATFORM_SCHEDULED_TOKEN" } } }] }, select: { id: true, publicReference: true, contractId: true }, orderBy: [{ billingDate: "asc" }, { id: "asc" }], take: limit });
  const repository = createPrismaSubscriptionRenewalLifecycleRepository();
  const result = { examined: rows.length, prepared: 0, skipped: 0, reconciled: 0, failed: 0, cancellationsExamined: cancellations.length, cancellationFailures, cancellationReconciliations };
  for (const row of rows) {
    try {
      const outcome = await withSerializableRetry(() => prepareSubscriptionRenewalPayment(repository, { billingCycleReference: row.publicReference, operationId: `subscription-renewal:${row.id}` }));
      if (outcome.outcome === "PREPARED" || (outcome.outcome === "REPLAY" && outcome.authorityMode === "PLATFORM_SCHEDULED_TOKEN")) {
        if (outcome.authorityMode === "PLATFORM_SCHEDULED_TOKEN") {
          if (!outcome.authorityReference || !outcome.invoiceReference || !outcome.paymentReference || !outcome.amount) throw new Error("Incomplete prepared renewal");
          const charged = await createPaystackRecurringProvider().chargeBillingCycle({ authorityReference: outcome.authorityReference, invoiceReference: outcome.invoiceReference, paymentReference: outcome.paymentReference, amount: outcome.amount, currency: "ZAR", operationId: `subscription-renewal:${row.id}` });
          if (charged.status !== "PENDING") result.reconciled++; else result.prepared++;
        } else result.prepared++;
      }
      else if (outcome.outcome === "RECONCILIATION_REQUIRED") {
        const changed = await prisma.$transaction(async (tx) => {
          const fenced = await tx.subscriptionBillingCycle.updateMany({ where: { id: row.id, status: "SCHEDULED", contract: { status: { in: ["ACTIVE", "GRACE", "PAST_DUE"] } } }, data: { status: "RECONCILIATION_REQUIRED" } });
          if (!fenced.count) return false;
          await tx.subscriptionReconciliationCase.upsert({ where: { caseKey: `subscription-renewal:${row.id}` }, create: { publicReference: `subrec_${randomUUID()}`, caseKey: `subscription-renewal:${row.id}`, contractId: row.contractId, billingCycleId: row.id, reason: "APPLICATION_FAILURE", priority: "HIGH", safeSummary: "Renewal preparation requires provider authority or cycle review.", safeEvidence: { source: "renewal_processor" } }, update: { status: "OPEN", resolvedAt: null, resolutionCode: null, lastObservedAt: now } });
          return true;
        });
        if (changed) result.reconciled++; else result.skipped++;
      } else result.skipped++;
    } catch { result.failed++; }
  }
  return result;
}
