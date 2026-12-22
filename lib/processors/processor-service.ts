import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { acquireProcessorLease, completeProcessorRun, listProcessorRuns } from "./lease-authority";
import {
  PROCESSOR_REGISTRY,
  getRegisteredProcessor,
  type RegisteredProcessor,
  type ProcessorName,
  type ImplementedProcessorName,
} from "./processor-registry";
import { recordAdminActivity } from "@/lib/services/admin-activity.service";
import { safeOperationalText } from "@/lib/operations/phase5-repository";

export interface ExecuteProcessorOptions {
  name: ProcessorName | string;
  partition?: string;
  mode?: "DRY_RUN" | "APPLY";
  batchSize?: number;
  actorUserId?: string;
  operationId?: string;
  coalesceZeroWorkHeartbeat?: boolean;
}

export interface ProcessorExecutionResult {
  success: boolean;
  name: string;
  version: string;
  mode: "DRY_RUN" | "APPLY";
  operationId: string;
  status: string;
  itemsExamined: number;
  itemsClaimed: number;
  itemsCompleted: number;
  itemsSkipped: number;
  itemsRetried: number;
  itemsReconciled: number;
  failureCount: number;
  safeSummary: string;
  executedAt: string;
}

export interface ProcessorHandlerContext {
  mode: "DRY_RUN" | "APPLY";
  batchSize: number;
  operationId: string;
  actorUserId?: string;
  partition?: string;
}

export interface ProcessorHandlerOutcome {
  itemsExamined: number;
  itemsClaimed: number;
  itemsCompleted: number;
  itemsSkipped: number;
  itemsRetried: number;
  itemsReconciled: number;
  safeSummary: string;
}

export type ProcessorHandler = (context: ProcessorHandlerContext) => Promise<ProcessorHandlerOutcome>;

export const PROCESSOR_HANDLERS: Record<ImplementedProcessorName, ProcessorHandler> = {
  "process-privacy-requests": async ({ mode, batchSize }) => {
    const { runConsentWithdrawalBatch } = await import("@/lib/privacy/consent-withdrawal-batch");
    return runConsentWithdrawalBatch({ mode, batchSize });
  },
  "process-promoter-qualifications": async ({ mode, batchSize }) => {
    if (mode === "APPLY") {
      const { enforceGovernedModuleOrFallback } = await import("@/lib/governance/module-activation");
      const readiness = await import("@/lib/promoters/production-readiness");
      await enforceGovernedModuleOrFallback(
        () => readiness.resolvePromotersGovernedReady(),
        () => readiness.assertPromotersProductionReady(),
      );
    }
    const discovered = mode === "APPLY" ? await (await import("@/lib/promoters/qualification-discovery")).discoverPromoterQualifications(batchSize) : { examined: 0, observed: 0, failed: 0 };
    const candidates = await prisma.promoterQualification.findMany({
      where: { status: "EVIDENCE_OBSERVED" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: batchSize,
      select: { id: true, publicReference: true },
    });
    if (mode === "DRY_RUN") return { itemsExamined: candidates.length, itemsClaimed: 0, itemsCompleted: 0, itemsSkipped: candidates.length, itemsRetried: 0, itemsReconciled: 0, safeSummary: `Found ${candidates.length} observed promoter qualifications.` };
    const { confirmPromoterQualification } = await import("@/lib/promoters/qualification-earning.service");
    let completed = 0, reconciled = 0;
    for (const candidate of candidates) {
      const operationId = `process-promoter-qualifications:${createHash("sha256").update(candidate.publicReference).digest("hex").slice(0, 32)}`;
      const result = await confirmPromoterQualification(prisma, { qualificationId: candidate.id, operationId, requireCanonicalEvidence: true });
      if (result.status === "RECONCILIATION_REQUIRED") reconciled++; else completed++;
    }
    const funding = await (await import("@/lib/promoters/revenue-funding.service")).runPromoterRevenueFundingBatch(batchSize);
    const periods = await (await import("@/lib/promoters/period-evaluation-batch")).runPromoterPeriodEvaluationBatch(batchSize);
    return { itemsExamined: candidates.length + discovered.examined + funding.examined + periods.examined, itemsClaimed: completed + reconciled + funding.completed + funding.reconciled + periods.examined, itemsCompleted: completed + funding.completed + periods.completed, itemsSkipped: funding.examined - funding.completed - funding.reconciled - funding.failed, itemsRetried: discovered.failed + funding.failed + periods.failed, itemsReconciled: reconciled + funding.reconciled, safeSummary: `Observed ${discovered.observed} new and confirmed ${completed} promoter qualifications; posted ${funding.completed} revenue-backed transitions; evaluated ${periods.completed} completed monthly periods; ${discovered.failed + funding.failed + periods.failed} retryable failures.` };
  },
  "process-valid-click-charges": async ({ mode, batchSize }) => {
    const { runAdvertisingClickBatch } = await import("@/lib/advertising/click-charge-batch");
    const result = await runAdvertisingClickBatch({ limit: batchSize, apply: mode === "APPLY" });
    if (result.failed) throw new Error(`Advertising click processing failed for ${result.failed} event(s).`);
    return { itemsExamined: result.examined, itemsClaimed: result.charged + result.reconciled, itemsCompleted: result.charged, itemsSkipped: mode === "DRY_RUN" ? result.examined : 0, itemsRetried: 0, itemsReconciled: result.reconciled, safeSummary: `Advertising clicks: ${result.charged} charged, ${result.reconciled} require review.` };
  },
  "process-subscription-renewals": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const now = new Date();
      const candidates = await prisma.subscriptionBillingCycle.findMany({
        where: { status: "SCHEDULED", billingDate: { lte: now }, contract: { status: { in: ["ACTIVE", "GRACE", "PAST_DUE"] } } },
        select: { id: true },
        take: batchSize,
      });
      return { itemsExamined: candidates.length, itemsClaimed: 0, itemsCompleted: 0, itemsSkipped: candidates.length, itemsRetried: 0, itemsReconciled: 0, safeSummary: `[DRY_RUN] Identified ${candidates.length} due subscription billing cycles.` };
    }
    const { runSubscriptionRenewalBatch } = await import("@/lib/subscriptions/subscription-renewal-batch");
    const result = await runSubscriptionRenewalBatch({ limit: batchSize });
    if (result.failed || result.cancellationFailures) throw new Error(`Subscription renewal preparation failed for ${result.failed} cycle(s); ${result.cancellationFailures ?? 0} cancellation case(s) could not be recorded.`);
    const cancellations = result.cancellationsExamined ?? 0;
    const cancellationCases = result.cancellationReconciliations ?? 0;
    return { itemsExamined: result.examined + cancellations, itemsClaimed: result.prepared + result.reconciled + cancellations, itemsCompleted: result.prepared + cancellations - cancellationCases, itemsSkipped: result.skipped, itemsRetried: 0, itemsReconciled: result.reconciled + cancellationCases, safeSummary: `Prepared ${result.prepared} renewals; ${result.reconciled} renewals require review; examined ${cancellations} cancellations (${cancellationCases} require review).` };
  },
  "deliver-developer-webhooks": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const now = new Date();
      const [pendingCount, retryCount] = await Promise.all([
        prisma.developerWebhookDelivery.count({ where: { status: "PENDING", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] } }),
        prisma.developerWebhookDelivery.count({ where: { status: "FAILED_RETRYABLE", nextAttemptAt: { lte: now } } }),
      ]);
      const examined = Math.min(batchSize, pendingCount + retryCount);
      return { itemsExamined: examined, itemsClaimed: 0, itemsCompleted: 0, itemsSkipped: examined, itemsRetried: 0, itemsReconciled: 0, safeSummary: `[DRY_RUN] Identified ${pendingCount + retryCount} pending/retryable developer webhook deliveries.` };
    }
    const { assertDeveloperApiProductionReady } = await import("@/lib/developer-api/production-readiness");
    await assertDeveloperApiProductionReady();
    const [{ recoverStaleWebhookClaims }, { resolveDeveloperApiProductionCompositionAsync }] = await Promise.all([import("@/lib/developer-api/webhook-recovery"), import("@/lib/developer-api/composition-root")]);
    const recovery = await recoverStaleWebhookClaims({ limit: batchSize });
    const composition = await resolveDeveloperApiProductionCompositionAsync();
    const processor = composition.services.processors;
    const retries = await processor.select("retry", Math.ceil(batchSize / 2));
    const remaining = batchSize - retries.length;
    const pending = remaining ? await processor.select("deliver", remaining) : [];
    let completed = 0, failed = 0;
    for (const candidate of [...retries, ...pending]) {
      try { const result = await processor.apply(candidate.kind === "retry" ? "retry" : "deliver", candidate) as { status?: string }; if (result.status === "SUCCEEDED") completed++; else failed++; }
      catch { failed++; }
    }
    if (failed) throw new Error(`Webhook delivery encountered ${failed} failure(s); retry or reconciliation is required.`);
    return { itemsExamined: retries.length + pending.length, itemsClaimed: completed, itemsCompleted: completed, itemsSkipped: 0, itemsRetried: retries.length, itemsReconciled: recovery.recovered, safeSummary: `Webhook delivery completed ${completed}; ${recovery.recovered} interrupted claims require review.` };
  },
  "generate-report-jobs": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const now = new Date();
      const candidates = await prisma.reportJob.findMany({
        where: { OR: [{ status: "QUEUED" }, { status: "FAILED_RETRYABLE", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }, { status: "RUNNING", claimExpiresAt: { lte: now } }] },
        select: { id: true },
        take: batchSize,
      });
      return { itemsExamined: candidates.length, itemsClaimed: 0, itemsCompleted: 0, itemsSkipped: candidates.length, itemsRetried: 0, itemsReconciled: 0, safeSummary: `[DRY_RUN] Identified ${candidates.length} queued/retryable/expired report jobs.` };
    }
    const { isActualProductionInstance } = await import("@/lib/promotions/production-lock");
    if (process.env.VERCEL_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production" || isActualProductionInstance()) {
      const { assertReportingProductionReady } = await import("@/lib/reporting/production-readiness");
      await assertReportingProductionReady();
    }
    const [{ recoverExpiredReportClaims }, { runReportBatch }] = await Promise.all([import("@/lib/reporting/report-recovery-batch"), import("@/lib/reporting/report-batch")]);
    const recovery = await recoverExpiredReportClaims({ limit: batchSize });
    const retried = await runReportBatch(Math.ceil(batchSize / 2), "FAILED_RETRYABLE");
    const remaining = batchSize - retried.examined;
    const queued = remaining ? await runReportBatch(remaining, "QUEUED") : { examined: 0, completed: 0, skipped: 0, failed: 0 };
    if (retried.failed + queued.failed) throw new Error("Report generation encountered failures; retries or review are required.");
    const completed = retried.completed + queued.completed;
    return { itemsExamined: retried.examined + queued.examined, itemsClaimed: completed, itemsCompleted: completed, itemsSkipped: retried.skipped + queued.skipped, itemsRetried: 0, itemsReconciled: recovery.recovered, safeSummary: `Report generation completed ${completed}; recovered ${recovery.recovered} expired claims.` };
  },
  "expire-developer-api-credentials": async ({ mode, batchSize }) => {
    const { resolveDeveloperApiProductionCompositionAsync } = await import("@/lib/developer-api/composition-root");
    const composition = await resolveDeveloperApiProductionCompositionAsync();
    const processor = composition.services.processors;
    const candidates = await processor.select("expire-credentials", batchSize);
    let completed = 0, skipped = 0;
    for (const candidate of candidates) {
      if (mode === "DRY_RUN") { skipped++; continue; }
      const result = await processor.apply("expire-credentials", candidate) as { expired: boolean };
      if (result.expired) completed++; else skipped++;
    }
    return { itemsExamined: candidates.length, itemsClaimed: completed, itemsCompleted: completed, itemsSkipped: skipped, itemsRetried: 0, itemsReconciled: 0, safeSummary: `Developer credential expiry: ${completed} expired, ${skipped} unchanged.` };
  },
  "expire-report-artifacts": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const candidates = await prisma.reportExportArtifact.findMany({
        where: { storageDeletedAt: null, expiresAt: { lte: new Date() } },
        select: { id: true },
        take: batchSize,
      });
      return { itemsExamined: candidates.length, itemsClaimed: 0, itemsCompleted: 0, itemsSkipped: candidates.length, itemsRetried: 0, itemsReconciled: 0, safeSummary: `[DRY_RUN] Identified ${candidates.length} expired report artifacts.` };
    }
    const { isActualProductionInstance } = await import("@/lib/promotions/production-lock");
    if (process.env.VERCEL_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production" || isActualProductionInstance()) {
      const { assertReportingProductionReady } = await import("@/lib/reporting/production-readiness");
      await assertReportingProductionReady();
    }
    const { expireReportArtifacts } = await import("@/lib/reporting/report-expiry-batch");
    const result = await expireReportArtifacts({ limit: batchSize });
    if (result.failed || result.skipped) throw new Error("Report artifact expiry requires reconciliation.");
    const completed = result.deleted + result.alreadyAbsent;
    return { itemsExamined: result.examined, itemsClaimed: completed, itemsCompleted: completed, itemsSkipped: 0, itemsRetried: 0, itemsReconciled: 0, safeSummary: `Report artifact expiry: ${completed} completed.` };
  },
  "end-expired-promotions": async ({ mode, batchSize }) => {
    const { expirePromotionCampaigns } = await import("@/lib/promotions/promotion-expiry-batch");
    const result = await expirePromotionCampaigns({ limit: batchSize, apply: mode === "APPLY" });
    if (result.failed) throw new Error(`Promotion expiry failed for ${result.failed} candidate(s); retry is required.`);
    const { expirePromotionReservations } = await import("@/lib/promotions/promotion-reservation-expiry-batch");
    const reservations = await expirePromotionReservations({ limit: batchSize, apply: mode === "APPLY" });
    if (reservations.failed) throw new Error(`Promotion reservation expiry failed for ${reservations.failed} candidate(s); retry is required.`);
    return {
      itemsExamined: result.examined + reservations.examined, itemsClaimed: result.ended + reservations.released, itemsCompleted: result.ended + reservations.released,
      itemsSkipped: result.skipped + reservations.skipped, itemsRetried: 0, itemsReconciled: 0,
      safeSummary: `Promotion expiry: ${result.ended} campaigns ended, ${reservations.released} reservations released.`,
    };
  },
  "reconcile-customer-cashback": async ({ mode, batchSize }) => {
    const { runCashbackBatch } = await import("@/lib/rewards/cashback-batch");
    return runCashbackBatch({ mode, batchSize });
  },
  "reconcile-customer-parcel-loyalty": async ({ mode, batchSize }) => {
    const { runCustomerParcelLoyaltyBatch } = await import("@/lib/rewards/customer-loyalty-batch");
    return runCustomerParcelLoyaltyBatch({ mode, batchSize });
  },
  "process-ordinary-referral-awards": async ({ mode, batchSize, actorUserId }) => {
    if (mode === "DRY_RUN") {
      const candidates = await prisma.referralEvent.findMany({
        where: {
          source: "ORDINARY_SIGNUP",
          status: "PENDING",
          targetUserId: { not: null },
        },
        take: batchSize,
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      return {
        itemsExamined: candidates.length,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: candidates.length,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Found ${candidates.length} pending referral events to evaluate.`,
      };
    }
    const { processAutomaticOrdinaryReferralAwards } = await import("@/lib/rewards/ordinary-referral-award.service");
    const result = await processAutomaticOrdinaryReferralAwards({ batchSize, actorUserId });
    return {
      itemsExamined: result.itemsExamined,
      itemsClaimed: result.itemsAwarded,
      itemsCompleted: result.itemsAwarded,
      itemsSkipped: result.itemsSkipped,
      itemsRetried: result.itemsFailed,
      itemsReconciled: result.itemsAwarded,
      safeSummary: result.safeSummary,
    };
  },
  "reconcile-expired-dispatch": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const candidates = await prisma.orderAssignment.findMany({
        where: { status: "ASSIGNED", expiresAt: { lte: new Date() } },
        select: { id: true },
        take: batchSize,
      });
      return {
        itemsExamined: candidates.length,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: candidates.length,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Found ${candidates.length} expired dispatch offers to reconcile.`,
      };
    }
    const { reconcileExpiredDispatchOffers } = await import("@/lib/services/dispatch-assignment.service");
    const result = await reconcileExpiredDispatchOffers(batchSize);
    return {
      itemsExamined: result.scanned,
      itemsClaimed: result.expired,
      itemsCompleted: result.expired,
      itemsSkipped: result.scanned - result.expired,
      itemsRetried: 0,
      itemsReconciled: result.expired,
      safeSummary: `Reconciled ${result.expired} expired dispatch offers out of ${result.scanned} scanned.`,
    };
  },
  "dispatch-marketplace-orders": async (context) => {
    const { dispatchReadyMarketplaceOrdersBatch } = await import("@/lib/services/marketplace-dispatch-eligibility.service");
    return dispatchReadyMarketplaceOrdersBatch(context);
  },
  "process-earning-lifecycle": async (context) => {
    const { runEarningLifecycleBatch } = await import("@/lib/services/earning-lifecycle-batch.service");
    return runEarningLifecycleBatch(context);
  },
  "initialize-marketplace-store-orders": async (context) => {
    const { initializeMarketplaceOrdersBatch } = await import("@/lib/marketplace-checkout/lifecycle-batch.service");
    return initializeMarketplaceOrdersBatch(context);
  },
  "expire-marketplace-reservations": async (context) => {
    const { expireMarketplaceReservationsBatch } = await import("@/lib/marketplace-checkout/lifecycle-batch.service");
    return expireMarketplaceReservationsBatch(context);
  },
  "settle-marketplace-store-orders": async (context) => {
    const { runMarketplaceSettlementBatch } = await import("@/lib/marketplace-checkout/settlement-batch.service");
    return runMarketplaceSettlementBatch(context);
  },
  "consume-verified-payment-events": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const { countVerifiedPaymentWork } = await import(
        "@/lib/payments/verified-payment-event-processor.service"
      );
      const candidateCount = await countVerifiedPaymentWork(batchSize);
      return {
        itemsExamined: candidateCount,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: candidateCount,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Evaluated ${candidateCount} verified payment event intents; 0 mutated.`,
      };
    }
    const { consumeVerifiedPaymentEvents } = await import("@/lib/payments/verified-payment-event-processor.service");
    const outcomes = await consumeVerifiedPaymentEvents({ limit: batchSize });
    const itemsExamined = Object.values(outcomes).reduce((sum, n) => sum + n, 0);
    const itemsCompleted =
      outcomes.MARKETPLACE_FINALIZED +
      outcomes.SUBSCRIPTION_ACTIVATED +
      outcomes.MANAGED_MARKETING_RECOGNIZED +
      outcomes.NO_DOWNSTREAM_EFFECT;
    const itemsSkipped = outcomes.SKIPPED;
    const itemsReconciled = outcomes.RECONCILIATION_REQUIRED;
    const itemsClaimed = itemsCompleted + itemsReconciled;
    return {
      itemsExamined,
      itemsClaimed,
      itemsCompleted,
      itemsSkipped,
      itemsRetried: 0,
      itemsReconciled,
      safeSummary: `Payment events processed: ${itemsCompleted} finalized, ${itemsReconciled} reconciliation needed, ${itemsSkipped} skipped.`,
    };
  },

  "apply-paystack-webhook-events": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const candidates = await prisma.paymentWebhookEvent.findMany({
        where: {
          provider: "PAYSTACK",
          OR: [
            { processingStatus: "RECEIVED" },
            {
              processingStatus: "PROCESSING",
              leaseExpiresAt: { not: null, lt: new Date() },
            },
          ],
        },
        take: batchSize,
        select: { id: true },
      });
      return {
        itemsExamined: candidates.length,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: candidates.length,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Evaluated ${candidates.length} pending Paystack webhook inbox events; 0 claimed or mutated.`,
      };
    }
    const { applyPaystackWebhookEventsBatch } = await import(
      "@/lib/services/paystack-webhook-application.service"
    );
    const result = await applyPaystackWebhookEventsBatch({ batchSize });
    return {
      itemsExamined: result.itemsExamined,
      itemsClaimed: result.itemsClaimed,
      itemsCompleted: result.itemsCompleted,
      itemsSkipped: result.itemsSkipped,
      itemsRetried: result.itemsRetried,
      itemsReconciled: result.itemsReconciled,
      safeSummary: result.safeSummary,
    };
  },

  "scan-paystack-transfer-reconciliation": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const staleCutoff = new Date(Date.now() - 15 * 60 * 1000);
      const candidates = await prisma.withdrawalPayoutAttempt.findMany({
        where: {
          status: { in: ["PROCESSING", "UNKNOWN"] },
          externalReference: { not: null, startsWith: "kt_wpa_" },
          OR: [
            { lastPolledAt: null, createdAt: { lte: staleCutoff } },
            { lastPolledAt: { lte: staleCutoff } },
          ],
        },
        take: batchSize,
        select: { id: true },
      });
      return {
        itemsExamined: candidates.length,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: candidates.length,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Evaluated ${candidates.length} stale Paystack payout attempts; 0 queried or mutated.`,
      };
    }
    const { scanPaystackTransferReconciliation } = await import(
      "@/lib/services/paystack-transfer-reconciliation.service"
    );
    const result = await scanPaystackTransferReconciliation({ limit: batchSize });
    return {
      itemsExamined: result.itemsExamined,
      itemsClaimed: result.itemsExamined,
      itemsCompleted: result.itemsSucceeded + result.itemsFailed + result.itemsReversed,
      itemsSkipped: result.itemsPending,
      itemsRetried: result.itemsErrored,
      // Reconciled anomalies are cases opened by the transfer authority,
      // not only actual reversals. A reversed payout is a separate terminal state.
      itemsReconciled: result.itemsReconciliationRequired,
      safeSummary: result.safeSummary,
    };
  },

  "finalize-paid-marketplace-checkouts": async ({ mode, batchSize }) => {
    if (mode === "DRY_RUN") {
      const { countVerifiedPaymentWork } = await import(
        "@/lib/payments/verified-payment-event-processor.service"
      );
      const candidateCount = await countVerifiedPaymentWork(batchSize, [
        "MARKETPLACE_CHECKOUT",
      ]);
      return {
        itemsExamined: candidateCount,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: candidateCount,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Evaluated ${candidateCount} paid checkout intents; 0 mutated.`,
      };
    }
    const { consumeVerifiedPaymentEvents } = await import("@/lib/payments/verified-payment-event-processor.service");
    const outcomes = await consumeVerifiedPaymentEvents({ limit: batchSize, subjectTypes: ["MARKETPLACE_CHECKOUT"] });
    const itemsExamined = Object.values(outcomes).reduce((sum, n) => sum + n, 0);
    const itemsCompleted = outcomes.MARKETPLACE_FINALIZED;
    const itemsSkipped = outcomes.SKIPPED;
    const itemsReconciled = outcomes.RECONCILIATION_REQUIRED;
    const itemsClaimed = itemsCompleted + itemsReconciled;
    return {
      itemsExamined,
      itemsClaimed,
      itemsCompleted,
      itemsSkipped,
      itemsRetried: 0,
      itemsReconciled,
      safeSummary: `Marketplace checkout finalization: ${itemsCompleted} finalized, ${itemsReconciled} reconciliation needed, ${itemsSkipped} skipped.`,
    };
  },

  "release-mature-store-earnings": async ({ mode, batchSize }) => {
    const mature = await prisma.storeEarning.findMany({
      where: { status: "ACCRUED", releaseEligibleAt: { lte: new Date() }, refundReservedAmount: 0 },
      select: { id: true },
      orderBy: [{ releaseEligibleAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    const itemsExamined = mature.length;
    let itemsCompleted = 0;
    let itemsRetried = 0;
    if (mode === "APPLY") {
      const { releaseStoreEarning } = await import("@/lib/services/store-earning-release.service");
      for (const earning of mature) {
        try {
          await releaseStoreEarning({ earningId: earning.id, operationId: `mature-store-release:${randomUUID()}` });
          itemsCompleted += 1;
        } catch {
          itemsRetried += 1;
        }
      }
    }
    return {
      itemsExamined,
      itemsClaimed: itemsCompleted,
      itemsCompleted,
      itemsSkipped: mode === "DRY_RUN" ? itemsExamined : itemsExamined - itemsCompleted - itemsRetried,
      itemsRetried,
      itemsReconciled: 0,
      safeSummary:
        mode === "DRY_RUN"
          ? `[DRY_RUN] Evaluated ${itemsExamined} mature store earnings; 0 released.`
          : `Evaluated ${itemsExamined} mature store earnings; released ${itemsCompleted}.`,
    };
  },

  "release-mature-driver-earnings": async ({ mode, batchSize }) => {
    const mature = await prisma.driverEarning.findMany({
      where: { status: "ACCRUED", releaseEligibleAt: { lte: new Date() } },
      select: { id: true },
      orderBy: [{ releaseEligibleAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    const itemsExamined = mature.length;
    let itemsCompleted = 0;
    let itemsRetried = 0;
    if (mode === "APPLY") {
      const { releaseDriverEarning } = await import("@/lib/services/driver-earning-release.service");
      for (const earning of mature) {
        try {
          await releaseDriverEarning({ earningId: earning.id, operationId: `mature-driver-release:${randomUUID()}` });
          itemsCompleted += 1;
        } catch {
          itemsRetried += 1;
        }
      }
    }
    return {
      itemsExamined,
      itemsClaimed: itemsCompleted,
      itemsCompleted,
      itemsSkipped: mode === "DRY_RUN" ? itemsExamined : itemsExamined - itemsCompleted - itemsRetried,
      itemsRetried,
      itemsReconciled: 0,
      safeSummary:
        mode === "DRY_RUN"
          ? `[DRY_RUN] Evaluated ${itemsExamined} mature driver earnings; 0 released.`
          : `Evaluated ${itemsExamined} mature driver earnings; released ${itemsCompleted}.`,
    };
  },

  "process-managed-marketing-lifecycle": async ({ mode, batchSize, operationId }) => {
    const { ManagedMarketingService } = await import("@/lib/advertising/managed-marketing.service");
    const lifecycleResult = await new ManagedMarketingService().runLifecycleProcessor({
      mode,
      batchSize,
      processorOperationId: operationId,
    });
    return {
      itemsExamined: lifecycleResult.itemsExamined,
      itemsClaimed: lifecycleResult.itemsClaimed,
      itemsCompleted: lifecycleResult.itemsCompleted,
      itemsSkipped: lifecycleResult.itemsSkipped,
      itemsRetried: 0,
      itemsReconciled: lifecycleResult.itemsReconciled,
      safeSummary: lifecycleResult.safeSummary,
    };
  },

  "process-data-retention": async ({ mode, batchSize, actorUserId }) => {
    const { runRetentionProcessor } = await import("@/lib/retention/retention-processor");
    const retentionResult = await runRetentionProcessor({
      mode,
      batchSize,
      actorUserId,
    });
    return {
      itemsExamined: retentionResult.itemsExamined,
      itemsClaimed: retentionResult.itemsClaimed,
      itemsCompleted: retentionResult.itemsCompleted,
      itemsSkipped: retentionResult.itemsSkipped,
      itemsRetried: 0,
      itemsReconciled: retentionResult.itemsReconciled,
      safeSummary: retentionResult.safeSummary,
    };
  },

  "scan-refund-reconciliation": async ({ mode }) => {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - 15 * 60_000);
    const staleProcessing = await prisma.refundExecutionAttempt.findMany({
      where: { status: "PROCESSING", updatedAt: { lte: staleBefore } },
      select: { id: true, publicReference: true, refund: { select: { id: true, publicReference: true } } },
    });
    const payments = await prisma.payment.findMany({
      where: { OR: [{ totalRefundedAmount: { gt: 0 } }, { totalRefundReservedAmount: { gt: 0 } }] },
      select: { id: true },
    });
    const itemsExamined = staleProcessing.length + payments.length;
    if (mode === "DRY_RUN") {
      return {
        itemsExamined,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: itemsExamined,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Scanned ${itemsExamined} refund reconciliation candidates; 0 cases opened.`,
      };
    }
    const { scanRefundReconciliation } = await import("@/lib/services/refund-reconciliation.service");
    await scanRefundReconciliation({ now, staleAfterMs: 15 * 60_000 });
    return {
      itemsExamined,
      itemsClaimed: staleProcessing.length,
      itemsCompleted: staleProcessing.length,
      itemsSkipped: 0,
      itemsRetried: 0,
      itemsReconciled: staleProcessing.length,
      safeSummary: `Refund reconciliation scan executed across ${itemsExamined} records; processed ${staleProcessing.length} stale attempts.`,
    };
  },

  "scan-withdrawal-reconciliation": async ({ mode, batchSize }) => {
    const threshold = new Date(Date.now() - 30 * 60_000);
    const stale = await prisma.withdrawalPayoutAttempt.findMany({
      where: { status: { in: ["PROCESSING", "UNKNOWN"] }, updatedAt: { lt: threshold } },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: batchSize,
      include: { withdrawal: { select: { id: true, publicReference: true, status: true } } },
    });
    const itemsExamined = stale.length;
    if (mode === "DRY_RUN") {
      return {
        itemsExamined,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: itemsExamined,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Scanned ${itemsExamined} stale withdrawal payout attempts; 0 cases opened.`,
      };
    }
    let casesOpened = 0;
    await prisma.$transaction(
      async (tx) => {
        for (const attempt of stale) {
          const reason = attempt.status === "UNKNOWN" ? "UNKNOWN_PAYOUT_OUTCOME" : "STALE_PROCESSING_ATTEMPT";
          const summary = `Withdrawal payout attempt remains ${attempt.status.toLowerCase()} beyond the reconciliation threshold.`;
          const caseKey = `withdrawal:${attempt.withdrawal.publicReference}:${reason}:${attempt.publicReference}`;
          await tx.withdrawalReconciliationCase.upsert({
            where: { caseKey },
            create: {
              publicReference: `WRC-${randomUUID().replaceAll("-", "").toUpperCase()}`,
              caseKey,
              withdrawalId: attempt.withdrawal.id,
              payoutAttemptId: attempt.id,
              reason,
              priority: "HIGH",
              safeSummary: summary,
            },
            update: {
              lastObservedAt: new Date(),
              observationCount: { increment: 1 },
            },
          });
          casesOpened += 1;
        }
      },
      { isolationLevel: "Serializable" },
    );
    return {
      itemsExamined,
      itemsClaimed: casesOpened,
      itemsCompleted: casesOpened,
      itemsSkipped: 0,
      itemsRetried: 0,
      itemsReconciled: casesOpened,
      safeSummary: `Withdrawal reconciliation scan observed ${casesOpened} stale payout attempt candidates.`,
    };
  },

  "scan-payment-reconciliation": async ({ mode, batchSize }) => {
    const threshold = new Date(Date.now() - 30 * 60_000);
    const staleAttempts = await prisma.paymentAttempt.findMany({
      where: {
        updatedAt: { lt: threshold },
        OR: [
          { status: "UNKNOWN" },
          { status: { in: ["RESERVED", "REQUESTING"] } },
          { status: "PROCESSING", webhookEvents: { none: { providerDataVerified: true } } },
          {
            status: "REQUIRES_ACTION",
            OR: [{ expiresAt: null }, { expiresAt: { lt: new Date() } }],
          },
        ],
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: batchSize,
      select: { id: true, paymentId: true, status: true, publicReference: true, provider: true },
    });
    const itemsExamined = staleAttempts.length;
    if (mode === "DRY_RUN") {
      return {
        itemsExamined,
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: itemsExamined,
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Scanned ${itemsExamined} payment reconciliation candidates; 0 cases opened.`,
      };
    }
    const { recoverPaystackAttemptViaVerify } = await import(
      "@/lib/services/paystack-verify-recovery.service"
    );
    const unresolvedAttempts: typeof staleAttempts = [];
    let recoveredCount = 0;
    let alreadyReconciledCount = 0;
    for (const attempt of staleAttempts) {
      if (attempt.provider === "PAYSTACK") {
        const recovery = await recoverPaystackAttemptViaVerify({
          attemptId: attempt.id,
          trigger: "scan_payment_reconciliation",
          allowStaleNotFound: true,
          staleCutoff: threshold,
        }).catch(() => null);
        if (recovery?.recovered || recovery?.outcome === "FAILED_VIA_VERIFY") {
          recoveredCount += 1;
          continue;
        }
        if (recovery?.outcome === "RECONCILIATION_REQUIRED") {
          alreadyReconciledCount += 1;
          continue;
        }
      }
      unresolvedAttempts.push(attempt);
    }
    const { openPaymentReconciliationCaseWithinTransaction } = await import(
      "@/lib/services/payment-reconciliation.service"
    );
    let casesOpened = 0;
    if (unresolvedAttempts.length > 0) {
      await prisma.$transaction(
        async (tx) => {
          for (const attempt of unresolvedAttempts) {
            await openPaymentReconciliationCaseWithinTransaction(tx, {
              paymentId: attempt.paymentId,
              attemptId: attempt.id,
              reason: "STALE_PROCESSING_ATTEMPT",
              provider: (attempt.provider ?? "PAYSTACK") as "PAYFAST" | "PAYSTACK",
              safeEvidence: { attemptReference: attempt.publicReference, observedStatus: attempt.status },
            });
            casesOpened += 1;
          }
        },
        { isolationLevel: "Serializable" },
      );
    }
    const totalReconciled = alreadyReconciledCount + casesOpened;
    return {
      itemsExamined,
      itemsClaimed: recoveredCount + totalReconciled,
      itemsCompleted: recoveredCount + totalReconciled,
      itemsSkipped: 0,
      itemsRetried: 0,
      itemsReconciled: totalReconciled,
      safeSummary: `Payment reconciliation scan recovered ${recoveredCount} attempts via Paystack verify and recorded ${totalReconciled} anomalies.`,
    };
  },

  "recover-missing-parcel-documents": async ({ mode, batchSize }) => {
    const { recoverMissingParcelDocumentsBatch } = await import("@/lib/shipment-documents/recovery");
    return recoverMissingParcelDocumentsBatch({ mode, batchSize });
  },
  "expire-unpaid-courier-orders": async ({ mode, batchSize }) => {
    const { expireUnpaidCourierOrdersBatch } = await import(
      "@/lib/services/parcel-unpaid-expiry.service"
    );
    const result = await expireUnpaidCourierOrdersBatch({
      mode,
      batchSize,
    });
    return {
      itemsExamined: result.itemsExamined,
      itemsClaimed: result.itemsClaimed,
      itemsCompleted: result.itemsCompleted,
      itemsSkipped: result.itemsSkipped,
      itemsRetried: result.itemsRetried,
      itemsReconciled: result.itemsReconciled,
      safeSummary: result.safeSummary,
    };
  },

  "monitor-overdue-driver-cash": async ({ mode, batchSize }) => {
    const { scanOverdueDriverCashRemittanceBatch } = await import(
      "@/lib/services/driver-cash-overdue-sla.service"
    );
    const result = await scanOverdueDriverCashRemittanceBatch({
      mode,
      batchSize,
    });
    return {
      itemsExamined: result.itemsExamined,
      itemsClaimed: result.itemsClaimed,
      itemsCompleted: result.itemsCompleted,
      itemsSkipped: result.itemsSkipped,
      itemsRetried: result.itemsRetried,
      itemsReconciled: result.itemsReconciled,
      safeSummary: result.safeSummary,
    };
  },

  "escalate-unassigned-courier-orders": async ({ mode, batchSize }) => {
    const { scanUnassignedCourierOrdersBatch } = await import(
      "@/lib/services/unassigned-order-escalation.service"
    );
    const result = await scanUnassignedCourierOrdersBatch({
      mode,
      batchSize,
    });
    return {
      itemsExamined: result.itemsExamined,
      itemsClaimed: result.itemsClaimed,
      itemsCompleted: result.itemsCompleted,
      itemsSkipped: result.itemsSkipped,
      itemsRetried: result.itemsRetried,
      itemsReconciled: result.itemsReconciled,
      safeSummary: result.safeSummary,
    };
  },

  "deliver-notifications": async ({ mode, batchSize }) => {
    const { consumeCustomerOrderNotifications, listPendingCustomerOrderIntents } = await import("@/lib/notifications/customer-order-publication");
    const { hasPendingAdminAlertWork, retryPendingAdminAlertDeliveries } = await import("@/lib/notifications/admin-alert-dispatch.service");
    const { hasPendingResendWebhooksWork, recoverPendingResendWebhooks } = await import("@/lib/notifications/resend-webhook.service");
    const queuedCount = await prisma.notificationDelivery.count({ where: { status: "QUEUED" } });
    const sourceCount = (await listPendingCustomerOrderIntents(batchSize)).length;
    const hasAdminWork = await hasPendingAdminAlertWork(prisma);
    const hasWebhookWork = await hasPendingResendWebhooksWork(prisma);
    if (mode === "DRY_RUN") {
      return {
        itemsExamined: queuedCount + sourceCount + (hasAdminWork ? 1 : 0) + (hasWebhookWork ? 1 : 0),
        itemsClaimed: 0,
        itemsCompleted: 0,
        itemsSkipped: queuedCount + sourceCount + (hasAdminWork ? 1 : 0) + (hasWebhookWork ? 1 : 0),
        itemsRetried: 0,
        itemsReconciled: 0,
        safeSummary: `[DRY_RUN] Evaluated ${sourceCount} eligible customer events, ${queuedCount} queued deliveries${hasAdminWork ? ", pending admin alerts" : ""}${hasWebhookWork ? ", and pending Resend webhooks" : ""}; 0 dispatched.`,
      };
    }
    const publication = await consumeCustomerOrderNotifications(batchSize);
    const { deliverQueuedEmails } = await import("@/lib/notifications/queued-email-delivery");
    const delivery = await deliverQueuedEmails(batchSize);
    const adminRetries = await retryPendingAdminAlertDeliveries({ limit: Math.min(batchSize, 50) });
    const webhookRecovery = await recoverPendingResendWebhooks({ limit: Math.min(batchSize, 50), db: prisma });
    return {
      itemsExamined: publication.itemsExamined + delivery.itemsExamined + adminRetries.checked + webhookRecovery.examined,
      itemsClaimed: publication.itemsClaimed + delivery.itemsClaimed + adminRetries.checked + webhookRecovery.examined,
      itemsCompleted: publication.itemsCompleted + delivery.itemsCompleted + adminRetries.sent + webhookRecovery.reconciled,
      itemsSkipped: publication.itemsSkipped + delivery.itemsSkipped + adminRetries.cancelledByPolicy,
      itemsRetried: publication.itemsRetried + delivery.itemsRetried + adminRetries.failed + webhookRecovery.failed,
      itemsReconciled: publication.itemsReconciled + delivery.itemsReconciled + webhookRecovery.reconciled,
      safeSummary: `Customer notifications: ${publication.itemsCompleted} published; ${delivery.itemsCompleted} emails accepted; ${adminRetries.sent} admin alerts sent (${adminRetries.cancelledByPolicy} cancelled by policy); ${webhookRecovery.reconciled} webhooks reconciled; ${publication.itemsReconciled + delivery.itemsReconciled} require review.`,
    };
  },
};

export async function getProcessorInventory(): Promise<
  Array<RegisteredProcessor & { lastRun?: Record<string, unknown> | null }>
> {
  const processors = Object.values(PROCESSOR_REGISTRY) as RegisteredProcessor[];
  // A busy job must not push another job's last run out of a global window.
  // These bounded lookups use the (jobName, startedAt) index. A database error
  // must surface as unavailable inventory, rather than a false "Never run".
  return Promise.all(processors.map(async (processor) => {
    const [lastRun] = await listProcessorRuns(processor.name, 1);
    return { ...processor, lastRun: lastRun ? (lastRun as Record<string, unknown>) : null };
  }));
}

export async function executeRegisteredProcessor(
  options: ExecuteProcessorOptions,
): Promise<ProcessorExecutionResult> {
  const processor = getRegisteredProcessor(options.name);
  if (!processor) {
    throw new Error(`Unregistered processor '${options.name}' cannot be invoked.`);
  }

  const mode = options.mode ?? "DRY_RUN";
  if (mode === "DRY_RUN" && !processor.dryRunSupported) {
    throw new Error(`Processor '${options.name}' does not support dry-run mode.`);
  }

  if (processor.status === "DISABLED") {
    throw new Error(
      `PROCESSOR_HANDLER_NOT_IMPLEMENTED: Processor '${processor.name}' is currently disabled and has no active executable handler.`,
    );
  }

  const handler = PROCESSOR_HANDLERS[processor.name as ImplementedProcessorName];
  if (!handler) {
    throw new Error(
      `PROCESSOR_HANDLER_NOT_IMPLEMENTED: Processor '${processor.name}' does not have a registered domain handler.`,
    );
  }

  const leaseOwner = options.actorUserId ? `admin:${options.actorUserId}` : `cron:${processor.name}`;
  const batchSize = Math.min(options.batchSize ?? processor.defaultBatchSize, processor.maxBatchSize);

  let leaseResult;
  if (processor.leaseRequired) {
    leaseResult = await acquireProcessorLease({
      jobName: processor.name,
      partition: options.partition ?? processor.defaultPartition,
      leaseOwner,
      operationId: options.operationId,
      mode,
    });

    if (!leaseResult.acquired) {
      throw new Error(`Cannot execute processor '${processor.name}': ${leaseResult.reason}`);
    }
  }

  const operationId = leaseResult?.operationId ?? options.operationId ?? `OP-${Date.now()}`;
  const executedAt = new Date().toISOString();

  let failureCount = 0;

  try {
    const outcome = await handler({
      mode,
      batchSize,
      operationId,
      actorUserId: options.actorUserId,
      partition: options.partition,
    });

    const terminalStatus = mode === "DRY_RUN" ? "DRY_RUN_COMPLETED" : "APPLY_COMPLETED";

    if (processor.leaseRequired) {
      const completed = await completeProcessorRun({
        operationId,
        leaseOwner,
        status: terminalStatus,
        itemsClaimed: outcome.itemsClaimed,
        itemsCompleted: outcome.itemsCompleted,
        itemsRetried: outcome.itemsRetried,
        itemsReconciled: outcome.itemsReconciled,
        safeSummary: outcome.safeSummary,
        coalesceZeroWorkHeartbeat:
          options.coalesceZeroWorkHeartbeat === true && !options.actorUserId && mode === "APPLY",
      });
      if (!completed) throw new Error("PROCESSOR_LEASE_LOST: Processor completion requires its current unexpired lease.");
    }

    if (options.actorUserId) {
      await recordAdminActivity({
        actorUserId: options.actorUserId,
        action: "STATUS_CHANGE",
        entityType: "OperationalProcessor",
        entityId: processor.name,
        message: `Executed processor '${processor.name}' in ${mode} mode`,
        metadata: {
          operationId,
          mode,
          batchSize,
          itemsCompleted: outcome.itemsCompleted,
        },
      });
    }

    return {
      success: true,
      name: processor.name,
      version: processor.version,
      mode,
      operationId,
      status: terminalStatus,
      itemsExamined: outcome.itemsExamined,
      itemsClaimed: outcome.itemsClaimed,
      itemsCompleted: outcome.itemsCompleted,
      itemsSkipped: outcome.itemsSkipped,
      itemsRetried: outcome.itemsRetried,
      itemsReconciled: outcome.itemsReconciled,
      failureCount,
      safeSummary: outcome.safeSummary,
      executedAt,
    };
  } catch (err) {
    failureCount++;
    const safeErrorCategory = err instanceof Error ? err.name : "EXECUTION_FAILURE";
    const errSummary = safeOperationalText(err instanceof Error ? err.message : "Processor execution failed");

    if (processor.leaseRequired) {
      await completeProcessorRun({
        operationId,
        leaseOwner,
        status: "FAILED",
        safeErrorCategory,
        safeSummary: errSummary,
      }).catch(() => null);
    }

    throw err;
  }
}
