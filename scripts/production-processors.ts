import { createServer } from "node:http";
import { prisma } from "../lib/db/prisma";
import { executeRegisteredProcessor } from "../lib/processors/processor-service";
import { getProductionProcessorHealthState, getProductionProcessorHealthStatus } from "../lib/processors/production-health";
import { uninitializedMarketplaceOrdersWhere, expiredMarketplaceReservationsWhere } from "../lib/marketplace-checkout/lifecycle-batch.service";
import { dueMarketplaceSettlementJobsWhere } from "../lib/marketplace-checkout/settlement-batch.service";
import {
  createProcessorCadenceTracker,
  createProductionCycleWorkCheck,
  DELEGATED_COMPOSITE_PROCESSORS,
  evaluateCommercialGateState,
  evaluateOperationalWorkerGateState,
  hasEnabledCommercialProcessorWork,
  hasEnabledOrdinaryReferralWork,
  hasEnabledPromotionExpiryWork,
  mergeClusterProcessorHeartbeats,
  productionProcessors,
  resolveProcessorWorkerIdentity,
  resolveProcessorRole,
  resolveRoleScopedProcessors,
  runProductionCycle,
  summarizeProductionCycleReadiness,
  type ProcessorActivationState,
} from "../lib/processors/production-loop";
import { isActualProductionInstance, promotionsProductionReady } from "../lib/promotions/production-lock";
import { resolveReportingActivationState } from "../lib/reporting/activation";
import { resolveDeveloperApiActivationState } from "../lib/developer-api/activation";
import { resolveSubscriptionsGovernedReady } from "../lib/subscriptions/production-lock";
import { resolvePromotersGovernedReady } from "../lib/promoters/production-readiness";
import { resolveAdvertisingGovernedReady } from "../lib/advertising/production-lock";
import { PROCESSOR_REGISTRY, type ProcessorName } from "../lib/processors/processor-registry";
import { checkMarketplaceStoreOrderInitializationReadiness } from "../lib/processors/marketplace-store-order-readiness";
import type { ClusterProcessorHeartbeatValue, ProductionProcessor } from "../lib/processors/production-loop";
import { countVerifiedPaymentWork } from "../lib/payments/verified-payment-event-processor.service";
import { listPendingCustomerOrderIntents } from "../lib/notifications/customer-order-publication";
import { emailWorkWhere } from "../lib/notifications/email-delivery-recovery";
import { hasRequiredDomainNotificationWork } from "../lib/notifications/required-domain-intake";

let stopping = false;
let lastCycleAt = 0;
let healthy = false;
let readinessBlockers: string[] = [];
let activationGatedProcessors: ProcessorName[] = [];
let wake: (() => void) | undefined;
const lastSuccessAtByProcessor = new Map<string, string>();
const server = createServer((request, response) => {
  const state = getProductionProcessorHealthState({ stopping, healthy, lastCycleAt });
  const status = getProductionProcessorHealthStatus(request.url ?? "", state);
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({
    ...state,
    processors: productionProcessors,
    activationGatedProcessors,
    readinessBlockers,
    registryCoverage: {
      totalRegistered: Object.keys(PROCESSOR_REGISTRY).length,
      scheduledInLoop: productionProcessors.length,
      delegatedComposite: DELEGATED_COMPOSITE_PROCESSORS,
    },
    lastCycleAt: lastCycleAt ? new Date(lastCycleAt).toISOString() : null,
  }));
});
if (process.env.KT_PROCESSOR_HTTP_DISABLED !== "true") server.listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
const shutdown = () => { stopping = true; healthy = false; wake?.(); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

async function main() {
  let firstCycle = true;
  let cycleDiscoveredBlockers: string[] = [];
  const workerId = resolveProcessorWorkerIdentity(process.env);
  const cadenceTracker = createProcessorCadenceTracker();

  const initialHeartbeat = await prisma.systemSetting
    .findUnique({ where: { key: "production_processor_heartbeat" }, select: { value: true } })
    .catch(() => null);
  if (initialHeartbeat?.value && typeof initialHeartbeat.value === "object" && "processors" in initialHeartbeat.value) {
    const priorProcessors = (initialHeartbeat.value as { processors?: Array<{ name?: string; lastSuccessAt?: string | null }> }).processors;
    if (Array.isArray(priorProcessors)) {
      for (const entry of priorProcessors) {
        if (entry?.name && typeof entry.lastSuccessAt === "string") {
          lastSuccessAtByProcessor.set(entry.name, entry.lastSuccessAt);
        }
      }
    }
  }

  async function resolveActivationState(name: ProductionProcessor): Promise<{ activationState: ProcessorActivationState; blockerCode: string | null }> {
    const isProd = process.env.VERCEL_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production" || isActualProductionInstance();
    const reportingActivation = (name === "expire-report-artifacts" || name === "generate-report-jobs")
      ? await resolveReportingActivationState({ db: prisma })
      : null;
    const reportingApproved = !isProd || Boolean(reportingActivation?.approved);
    const developerApiActivation = (name === "expire-developer-api-credentials" || name === "deliver-developer-webhooks")
      ? await resolveDeveloperApiActivationState({ db: prisma })
      : null;
    const developerApiApproved = Boolean(developerApiActivation?.active);
    if (name === "process-ordinary-referral-awards") {
      const authorized = process.env.KT_ORDINARY_REFERRAL_WORKER_AUTHORIZED === "true";
      const setting = await prisma.systemSetting.findUnique({ where: { key: "referral.reward_issuing_enabled" }, select: { type: true, value: true } });
      const settingEnabled = setting?.type === "BOOLEAN" && setting.value === true;
      return evaluateOperationalWorkerGateState({ enabled: authorized && settingEnabled, blockerCode: "ORDINARY_REFERRAL_WORKFLOW" });
    }
    if (name === "end-expired-promotions") {
      return evaluateCommercialGateState({ enabled: process.env.KT_PROMOTION_EXPIRY_WORKER_ENABLED === "true", approved: promotionsProductionReady(), blockerCode: "PROMOTIONS_PRODUCTION_LOCKED" });
    }
    if (name === "expire-report-artifacts") {
      return evaluateCommercialGateState({ enabled: process.env.KT_REPORT_EXPIRY_WORKER_ENABLED === "true", approved: reportingApproved, blockerCode: "REPORTING_PRODUCTION_LOCKED" });
    }
    if (name === "generate-report-jobs") {
      return evaluateCommercialGateState({ enabled: process.env.KT_REPORT_GENERATION_WORKER_ENABLED === "true", approved: reportingApproved, blockerCode: "REPORTING_PRODUCTION_LOCKED" });
    }
    if (name === "expire-developer-api-credentials") {
      return evaluateCommercialGateState({ enabled: process.env.KT_DEVELOPER_CREDENTIAL_EXPIRY_ENABLED === "true", approved: developerApiApproved, blockerCode: "DEVELOPER_API_PRODUCTION_LOCKED" });
    }
    if (name === "process-subscription-renewals") {
      return evaluateCommercialGateState({ enabled: process.env.KT_SUBSCRIPTION_RENEWAL_WORKER_ENABLED !== "false", approved: await resolveSubscriptionsGovernedReady({ db: prisma }), blockerCode: "SUBSCRIPTIONS_PRODUCTION_LOCKED" });
    }
    if (name === "process-promoter-qualifications") {
      return evaluateCommercialGateState({ enabled: process.env.KT_PROMOTER_QUALIFICATION_WORKER_ENABLED !== "false", approved: await resolvePromotersGovernedReady({ db: prisma }), blockerCode: "PROMOTERS_PRODUCTION_LOCKED" });
    }
    if (name === "process-valid-click-charges") {
      return evaluateCommercialGateState({ enabled: process.env.KT_ADVERTISING_CLICK_WORKER_ENABLED !== "false", approved: await resolveAdvertisingGovernedReady({ db: prisma }), blockerCode: "ADVERTISING_PRODUCTION_LOCKED" });
    }
    if (name === "deliver-developer-webhooks") {
      return evaluateCommercialGateState({ enabled: process.env.KT_DEVELOPER_WEBHOOK_WORKER_ENABLED !== "false", approved: developerApiApproved, blockerCode: "DEVELOPER_API_PRODUCTION_LOCKED" });
    }
    if (name === "reconcile-customer-cashback") {
      return evaluateOperationalWorkerGateState({ enabled: process.env.KT_CASHBACK_WORKER_DISABLED !== "true", blockerCode: "CASHBACK_RECONCILE_WORKFLOW" });
    }
    if (name === "reconcile-customer-parcel-loyalty") {
      return evaluateOperationalWorkerGateState({ enabled: process.env.KT_LOYALTY_RECONCILE_WORKER_DISABLED !== "true", blockerCode: "LOYALTY_RECONCILE_WORKFLOW" });
    }
    return { activationState: "ACTIVE", blockerCode: null };
  }

  async function hasWork(name: ProductionProcessor) {
    if (name === "consume-verified-payment-events") return (await countVerifiedPaymentWork(1)) > 0;
    if (name === "apply-paystack-webhook-events") return !!await prisma.paymentWebhookEvent.findFirst({ where: { provider: "PAYSTACK", OR: [{ processingStatus: "RECEIVED" }, { processingStatus: "PROCESSING", leaseExpiresAt: { lt: new Date() } }] }, select: { id: true } });
    if (name === "settle-marketplace-store-orders") return !!await prisma.marketplaceStoreSettlementJob.findFirst({ where: dueMarketplaceSettlementJobsWhere(), select: { id: true } });
    if (name === "initialize-marketplace-store-orders") {
      const now = new Date();
      const readiness = await checkMarketplaceStoreOrderInitializationReadiness({
        hasReconciliationOrder: async () => !!await prisma.marketplaceStoreOrder.findFirst({ where: uninitializedMarketplaceOrdersWhere(true), select: { id: true } }),
        hasPendingOrder: async () => !!await prisma.marketplaceStoreOrder.findFirst({ where: uninitializedMarketplaceOrdersWhere(), select: { id: true } }),
        hasActivePolicy: async () => !!await prisma.storeOrderOperationalPolicy.findFirst({
          where: { status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] },
          select: { id: true },
        }),
      });
      cycleDiscoveredBlockers = readiness.blocker ? [readiness.blocker] : [];
      return readiness.hasWork;
    }
    if (name === "expire-marketplace-reservations") return !!await prisma.marketplaceInventoryReservation.findFirst({ where: expiredMarketplaceReservationsWhere(), select: { id: true } });
    // A persisted cursor may need one empty pass to wrap and revisit held work.
    if (name === "process-earning-lifecycle") return !!await prisma.order.findFirst({ where: { status: { in: ["DELIVERED", "COMPLETED"] }, assignments: { some: { status: "COMPLETED" } }, driverEarnings: { none: {} } }, select: { id: true } })
      || !!await prisma.storeEarning.findFirst({ where: { status: "ACCRUED", OR: [{ releaseEligibleAt: null }, { releaseEligibleAt: { lte: new Date() } }] }, select: { id: true } })
      || !!await prisma.driverEarning.findFirst({ where: { status: "ACCRUED", OR: [{ releaseEligibleAt: null }, { releaseEligibleAt: { lte: new Date() } }] }, select: { id: true } });
    if (name === "process-ordinary-referral-awards") return hasEnabledOrdinaryReferralWork({
      isAuthorized: process.env.KT_ORDINARY_REFERRAL_WORKER_AUTHORIZED === "true",
      isEnabled: async () => {
        const setting = await prisma.systemSetting.findUnique({ where: { key: "referral.reward_issuing_enabled" }, select: { type: true, value: true } });
        return setting?.type === "BOOLEAN" && setting.value === true;
      },
      hasPending: async () => !!await prisma.referralEvent.findFirst({ where: { source: "ORDINARY_SIGNUP", status: "PENDING", targetUserId: { not: null } }, select: { id: true } }),
    });
    if (name === "end-expired-promotions") return hasEnabledPromotionExpiryWork({
      enabled: process.env.KT_PROMOTION_EXPIRY_WORKER_ENABLED === "true",
      approved: promotionsProductionReady(),
      hasPending: async () => {
        if (await prisma.promotionCampaignVersion.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] }, endsAt: { lte: new Date() } }, select: { id: true } })) return true;
        const { expirePromotionReservations } = await import("../lib/promotions/promotion-reservation-expiry-batch");
        return (await expirePromotionReservations({ limit: 1, apply: false })).examined > 0;
      },
    });
    if (name === "expire-report-artifacts") {
      const reportingActivation = await resolveReportingActivationState({ db: prisma });
      const reportingReady = !(process.env.VERCEL_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production" || isActualProductionInstance()) || reportingActivation.active;
      return hasEnabledPromotionExpiryWork({
        enabled: process.env.KT_REPORT_EXPIRY_WORKER_ENABLED === "true",
        approved: reportingReady,
        hasPending: async () => !!await prisma.reportExportArtifact.findFirst({ where: { storageDeletedAt: null, expiresAt: { lte: new Date() } }, select: { id: true } }),
      });
    }
    if (name === "generate-report-jobs") {
      const reportingActivation = await resolveReportingActivationState({ db: prisma });
      const reportingReady = !(process.env.VERCEL_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production" || isActualProductionInstance()) || reportingActivation.active;
      return hasEnabledPromotionExpiryWork({
        enabled: process.env.KT_REPORT_GENERATION_WORKER_ENABLED === "true",
        approved: reportingReady,
        hasPending: async () => !!await prisma.reportJob.findFirst({ where: { OR: [{ status: "QUEUED" }, { status: "FAILED_RETRYABLE", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] }, { status: "RUNNING", claimExpiresAt: { lte: new Date() } }] }, select: { id: true } }),
      });
    }
    if (name === "expire-developer-api-credentials") {
      const devActivation = await resolveDeveloperApiActivationState({ db: prisma });
      return hasEnabledPromotionExpiryWork({
        enabled: process.env.KT_DEVELOPER_CREDENTIAL_EXPIRY_ENABLED === "true",
        approved: devActivation.active,
        hasPending: async () => !!await prisma.developerApiCredential.findFirst({ where: { status: { in: ["ACTIVE", "EXPIRING"] }, revokedAt: null, expiresAt: { lte: new Date() } }, select: { id: true } }),
      });
    }
    if (name === "reconcile-expired-dispatch") {
      return !!await prisma.orderAssignment.findFirst({
        where: { status: "ASSIGNED", expiresAt: { lte: new Date() } },
        select: { id: true },
      });
    }
    if (name === "recover-missing-parcel-documents") {
      const { hasMissingParcelDocuments } = await import("../lib/shipment-documents/recovery");
      return hasMissingParcelDocuments();
    }
    if (name === "expire-unpaid-courier-orders") {
      const { UNPAID_PARCEL_EXPIRY_ELIGIBLE_WHERE } = await import(
        "../lib/services/parcel-unpaid-expiry.service"
      );
      return !!await prisma.order.findFirst({
        where: UNPAID_PARCEL_EXPIRY_ELIGIBLE_WHERE(new Date()),
        select: { id: true },
      });
    }
    if (name === "monitor-overdue-driver-cash") {
      const { buildOverdueDriverCashWhere } = await import(
        "../lib/services/driver-cash-overdue-policy"
      );
      return !!await prisma.cashOnDelivery.findFirst({
        where: buildOverdueDriverCashWhere(new Date(), {
          collectorDriverId: { not: null },
        }),
        select: { id: true },
      });
    }
    if (name === "escalate-unassigned-courier-orders") {
      // The scan advances its durable position even across unpaid pages.
      // A dry run of the first few records would starve later paid orders.
      return true;
    }
    if (name === "dispatch-marketplace-orders") {
      return !!await prisma.marketplaceStoreOrderDeliveryBridge.findFirst({
        where: {
          courierOrderId: { not: null },
          status: { in: ["DISPATCH_PENDING", "DELIVERY_ORDER_CREATED"] },
          storeOrder: {
            acceptanceStatus: "ACCEPTED",
            OR: [
              { derivedStatus: "READY_FOR_PICKUP" },
              { preparationStatus: "READY_FOR_HANDOFF" },
            ],
          },
          courierOrder: {
            status: { in: ["CONFIRMED", "PICKUP_SCHEDULED"] },
            assignments: {
              none: {
                status: { in: ["ASSIGNED", "ACCEPTED"] },
                OR: [
                  { status: "ACCEPTED" },
                  { status: "ASSIGNED", expiresAt: { gt: new Date() } },
                  { status: "ASSIGNED", expiresAt: null },
                ],
              },
            },
          },
        },
        select: { id: true },
      });
    }
    if (name === "process-managed-marketing-lifecycle") {
      const now = new Date();
      return !!await prisma.managedMarketingRequest.findFirst({
        where: { OR: [{ status: "ENDED" }, { status: { in: ["SCHEDULED", "RUNNING", "PAUSED"] }, endsAt: { lte: now } }] },
        select: { id: true },
      });
    }
    if (name === "process-privacy-requests") {
      const { runConsentWithdrawalBatch } = await import("../lib/privacy/consent-withdrawal-batch");
      return (await runConsentWithdrawalBatch({ mode: "DRY_RUN", batchSize: 1 })).itemsExamined > 0;
    }
    if (name === "process-data-retention") {
      const { runRetentionProcessor } = await import("../lib/retention/retention-processor");
      const preview = await runRetentionProcessor({ mode: "DRY_RUN", batchSize: 1 });
      if (preview.itemsExamined > 0) return true;
      const { phase5Repository } = await import("../lib/operations/phase5-repository");
      const activePolicy = await phase5Repository.retentionPolicyVersion.findFirst({ where: { dataClass: "PRIVATE_MEDIA", status: "ACTIVE" } });
      if (!activePolicy) return false;
      return !!await prisma.privateMediaObject.findFirst({ where: { deletedAt: null, retentionUntil: { lte: new Date() } }, select: { id: true } });
    }
    if (name === "reconcile-customer-cashback") {
      if (process.env.KT_CASHBACK_WORKER_DISABLED === "true") return false;
      const { listCashbackCandidates } = await import("@/lib/rewards/cashback-batch");
      return (await listCashbackCandidates(1)).length > 0;
    }
    if (name === "reconcile-customer-parcel-loyalty") {
      if (process.env.KT_LOYALTY_RECONCILE_WORKER_DISABLED === "true") return false;
      const { runCustomerParcelLoyaltyBatch } = await import("../lib/rewards/customer-loyalty-batch");
      return (await runCustomerParcelLoyaltyBatch({ mode: "DRY_RUN", batchSize: 1 })).itemsExamined > 0;
    }
    if (name === "process-subscription-renewals") {
      return hasEnabledCommercialProcessorWork({
        enabled: process.env.KT_SUBSCRIPTION_RENEWAL_WORKER_ENABLED !== "false",
        approved: await resolveSubscriptionsGovernedReady({ db: prisma }),
        hasPending: async () => !!(await prisma.subscriptionBillingCycle.findFirst({
          where: { billingDate: { lte: new Date() }, contract: { status: { in: ["ACTIVE", "GRACE", "PAST_DUE"] } }, OR: [{ status: "SCHEDULED" }, { status: "PAYMENT_PENDING", renewalJob: { status: "PAYMENT_PENDING", attemptCount: 0 }, contract: { paymentAuthority: { mode: "PLATFORM_SCHEDULED_TOKEN" } } }] },
          select: { id: true },
        }) ?? await prisma.subscriptionContract.findFirst({ where: { status: "CANCELLATION_SCHEDULED", cancellationEffectiveAt: { lte: new Date() }, paymentAuthority: { mode: "PLATFORM_SCHEDULED_TOKEN" } }, select: { id: true } })),
      });
    }
    if (name === "process-promoter-qualifications") {
      return hasEnabledCommercialProcessorWork({
        enabled: process.env.KT_PROMOTER_QUALIFICATION_WORKER_ENABLED !== "false",
        approved: await resolvePromotersGovernedReady({ db: prisma }),
        // Qualification discovery, held revenue release/reversal and month-end
        // evaluation all advance durable cursors, including on empty passes.
        // The existing five-minute cadence limits scanning.
        hasPending: async () => true,
      });
    }
    if (name === "process-valid-click-charges") {
      return hasEnabledCommercialProcessorWork({
        enabled: process.env.KT_ADVERTISING_CLICK_WORKER_ENABLED !== "false",
        approved: await resolveAdvertisingGovernedReady({ db: prisma }),
        hasPending: async () => {
          const { runAdvertisingClickBatch } = await import("../lib/advertising/click-charge-batch");
          return (await runAdvertisingClickBatch({ limit: 1, apply: false })).examined > 0;
        },
      });
    }
    if (name === "deliver-developer-webhooks") {
      const devActivation = await resolveDeveloperApiActivationState({ db: prisma });
      return hasEnabledCommercialProcessorWork({
        enabled: process.env.KT_DEVELOPER_WEBHOOK_WORKER_ENABLED !== "false",
        approved: devActivation.active,
        hasPending: async () => !!await prisma.developerWebhookDelivery.findFirst({
          where: { status: { in: ["PENDING", "FAILED_RETRYABLE", "SENDING"] } },
          select: { id: true },
        }),
      });
    }
    // Finance reconcilers are deliberate periodic checks, even when no
    // existing case is visible. The cadence tracker prevents empty sweeps
    // every 30 seconds; the processors enforce their own batch limits.
    if (name === "scan-payment-reconciliation" ||
        name === "scan-refund-reconciliation" ||
        name === "scan-withdrawal-reconciliation" ||
        name === "scan-paystack-transfer-reconciliation") return true;
    const { hasPendingAdminAlertWork } = await import(
      "../lib/notifications/admin-alert-dispatch.service"
    );
    const { hasPendingResendWebhooksWork } = await import(
      "../lib/notifications/resend-webhook.service"
    );
    return await hasRequiredDomainNotificationWork(prisma) || (await listPendingCustomerOrderIntents(1)).length > 0 || !!await prisma.notificationDelivery.findFirst({ where: emailWorkWhere(), select: { id: true } }) || await hasPendingAdminAlertWork(prisma) || await hasPendingResendWebhooksWork(prisma);
  }
  while (!stopping) {
    cycleDiscoveredBlockers = [];
    const existingHeartbeatRow = await prisma.systemSetting
      .findUnique({ where: { key: "production_processor_heartbeat" }, select: { value: true } })
      .catch(() => null);
    const scopedProcessors = resolveRoleScopedProcessors({
      env: process.env,
      clusterHeartbeat: (existingHeartbeatRow?.value as unknown as ClusterProcessorHeartbeatValue | null) ?? null,
      now: new Date(),
    });
    const results = await runProductionCycle(
      executeRegisteredProcessor,
      () => stopping,
      createProductionCycleWorkCheck(hasWork, firstCycle, cadenceTracker),
      { shouldExecuteProcessor: (name) => scopedProcessors.has(name) },
    );
    firstCycle = false;
    lastCycleAt = Date.now();
    const cycleIso = new Date(lastCycleAt).toISOString();
    const cycleReadiness = summarizeProductionCycleReadiness(results, cycleDiscoveredBlockers);
    healthy = cycleReadiness.healthy;
    readinessBlockers = cycleReadiness.readinessBlockers;
    const activationStates = await Promise.all(results.map(async (result) => {
      if (result.status === "COMPLETED") {
        lastSuccessAtByProcessor.set(result.name, cycleIso);
      }
      const gate = await resolveActivationState(result.name).catch(() => ({
        activationState: "ACTIVATION_GATED" as const, blockerCode: "PROCESSOR_ACTIVATION_READ_FAILED",
      }));
      return {
        name: result.name,
        covered: scopedProcessors.has(result.name),
        status: result.status,
        itemsCompleted: result.itemsCompleted,
        itemsRetried: result.itemsRetried,
        activationState: gate.activationState,
        blockerCode: gate.blockerCode,
        lastSuccessAt: lastSuccessAtByProcessor.get(result.name) ?? null,
      };
    }));
    activationGatedProcessors = activationStates
      .filter((entry) => entry.activationState === "ACTIVATION_GATED")
      .map((entry) => entry.name);
    const releaseSha = process.env.RENDER_GIT_COMMIT ?? process.env.RAILWAY_GIT_COMMIT_SHA ?? null;
    const workerSnapshot = {
      workerId,
      role: resolveProcessorRole(process.env),
      observedAt: cycleIso,
      healthy,
      readinessBlockers,
      releaseSha,
      activationGatedProcessors,
      processors: activationStates,
    };
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('production_processor_heartbeat'))`;
        const existing = await tx.systemSetting.findUnique({
          where: { key: "production_processor_heartbeat" },
          select: { value: true },
        });
        // A peer may have published while we waited for this lock. Timestamp
        // the publication here so an older cycle cannot evict that newer peer.
        const publishedSnapshot = { ...workerSnapshot, observedAt: new Date().toISOString() };
        const merged = mergeClusterProcessorHeartbeats({
          workerSnapshot: publishedSnapshot,
          existingClusterHeartbeat: existing?.value,
          totalRegistered: Object.keys(PROCESSOR_REGISTRY).length,
        });
        for (const p of merged.processors) {
          if (p.lastSuccessAt) lastSuccessAtByProcessor.set(p.name, p.lastSuccessAt);
        }
        const workerKey = `production_processor_heartbeat:${workerId}`;
        await tx.systemSetting.upsert({
          where: { key: workerKey },
          create: { key: workerKey, label: `Operations processor heartbeat (${workerId})`, type: "JSON", value: publishedSnapshot },
          update: { value: publishedSnapshot },
        });
        await tx.systemSetting.upsert({
          where: { key: "production_processor_heartbeat" },
          create: { key: "production_processor_heartbeat", label: "Operations processor heartbeat", type: "JSON", value: merged },
          update: { value: merged },
        });
      });
    } catch { healthy = false; console.error(JSON.stringify({ event: "production_processors.heartbeat_failed", workerId, category: "DATABASE_UNAVAILABLE" })); }
    console.log(JSON.stringify({ event: "production_processors.cycle", workerId, healthy, readinessBlockers, activationGatedProcessors, results }));
    if (!stopping) await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { wake = undefined; resolve(); }, 30_000);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
    });
  }
}
main().catch(() => { console.error("Production processor loop failed."); process.exitCode = 1; })
  .finally(async () => { healthy = false; if (server.listening) server.close(); await prisma.$disconnect(); });
