import os from "node:os";
import { prisma } from "@/lib/db/prisma";
import { executeRegisteredProcessor } from "@/lib/processors/processor-service";
import type { ImplementedProcessorName } from "@/lib/processors/processor-registry";
import { logApplicationEvent } from "@/lib/observability/logger";
import { isActualProductionInstance, promotionsProductionReady } from "@/lib/promotions/production-lock";
import { resolveReportingActivationState } from "@/lib/reporting/activation";
import { resolveDeveloperApiActivationState } from "@/lib/developer-api/activation";
import { resolveSubscriptionsGovernedReady } from "@/lib/subscriptions/production-lock";
import { resolvePromotersGovernedReady } from "@/lib/promoters/production-readiness";
import { resolveAdvertisingGovernedReady } from "@/lib/advertising/production-lock";

const SCHEDULER_ID = `scheduler:${os.hostname()}:${process.pid}`;

interface ScheduledTask {
  name: ImplementedProcessorName;
  intervalMs: number;
  lastRunAt: number;
}

const SCHEDULED_TASKS: ScheduledTask[] = [
  // High-frequency jobs (every 1 minute)
  { name: "consume-verified-payment-events", intervalMs: 60_000, lastRunAt: 0 },
  { name: "finalize-paid-marketplace-checkouts", intervalMs: 60_000, lastRunAt: 0 },
  { name: "initialize-marketplace-store-orders", intervalMs: 60_000, lastRunAt: 0 },
  { name: "expire-marketplace-reservations", intervalMs: 60_000, lastRunAt: 0 },
  { name: "apply-paystack-webhook-events", intervalMs: 60_000, lastRunAt: 0 },
  { name: "reconcile-expired-dispatch", intervalMs: 60_000, lastRunAt: 0 },
  { name: "dispatch-marketplace-orders", intervalMs: 60_000, lastRunAt: 0 },
  { name: "deliver-notifications", intervalMs: 60_000, lastRunAt: 0 },

  // Medium-frequency jobs (every 5 minutes)
  { name: "process-earning-lifecycle", intervalMs: 300_000, lastRunAt: 0 },
  ...(process.env.KT_ORDINARY_REFERRAL_WORKER_AUTHORIZED === "true" ? [{ name: "process-ordinary-referral-awards" as const, intervalMs: 300_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_PROMOTION_EXPIRY_WORKER_ENABLED === "true" && promotionsProductionReady() ? [{ name: "end-expired-promotions" as const, intervalMs: 300_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_REPORT_EXPIRY_WORKER_ENABLED === "true" ? [{ name: "expire-report-artifacts" as const, intervalMs: 3_600_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_REPORT_GENERATION_WORKER_ENABLED === "true" ? [{ name: "generate-report-jobs" as const, intervalMs: 60_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_DEVELOPER_CREDENTIAL_EXPIRY_ENABLED === "true" ? [{ name: "expire-developer-api-credentials" as const, intervalMs: 3_600_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_SUBSCRIPTION_RENEWAL_WORKER_ENABLED !== "false" ? [{ name: "process-subscription-renewals" as const, intervalMs: 300_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_PROMOTER_QUALIFICATION_WORKER_ENABLED !== "false" ? [{ name: "process-promoter-qualifications" as const, intervalMs: 300_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_ADVERTISING_CLICK_WORKER_ENABLED !== "false" ? [{ name: "process-valid-click-charges" as const, intervalMs: 300_000, lastRunAt: 0 }] : []),
  ...(process.env.KT_DEVELOPER_WEBHOOK_WORKER_ENABLED !== "false" ? [{ name: "deliver-developer-webhooks" as const, intervalMs: 60_000, lastRunAt: 0 }] : []),
  { name: "process-managed-marketing-lifecycle", intervalMs: 300_000, lastRunAt: 0 },
  { name: "process-privacy-requests", intervalMs: 300_000, lastRunAt: 0 },
  ...(process.env.KT_LOYALTY_RECONCILE_WORKER_DISABLED !== "true" ? [{ name: "reconcile-customer-parcel-loyalty" as const, intervalMs: 300_000, lastRunAt: 0 }] : []),

  // Periodic reconciliation & accounting (every 15 to 30 minutes)
  { name: "scan-payment-reconciliation", intervalMs: 900_000, lastRunAt: 0 },
  { name: "scan-withdrawal-reconciliation", intervalMs: 900_000, lastRunAt: 0 },
  { name: "scan-paystack-transfer-reconciliation", intervalMs: 900_000, lastRunAt: 0 },
  { name: "scan-refund-reconciliation", intervalMs: 900_000, lastRunAt: 0 },

  // Settlement & cleanup (hourly)
  { name: "settle-marketplace-store-orders", intervalMs: 3_600_000, lastRunAt: 0 },
  { name: "release-mature-store-earnings", intervalMs: 3_600_000, lastRunAt: 0 },
  { name: "release-mature-driver-earnings", intervalMs: 3_600_000, lastRunAt: 0 },

  // Governance & Retention (daily / 24 hours)
  { name: "process-data-retention", intervalMs: 86_400_000, lastRunAt: 0 },
];

let isShuttingDown = false;
let runningTaskCount = 0;

function setupSignalHandlers() {
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logApplicationEvent({
      level: "INFO",
      event: "scheduler.shutdown_requested",
      message: `Scheduler received ${signal}, finishing in-flight tasks...`,
      actorReference: SCHEDULER_ID,
      outcome: "SUCCESS",
    });

    const deadline = Date.now() + 15_000;
    while (runningTaskCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    try {
      await prisma.$disconnect();
    } catch {
      // ignore
    }

    logApplicationEvent({
      level: "INFO",
      event: "scheduler.stopped",
      message: "Scheduler stopped cleanly.",
      actorReference: SCHEDULER_ID,
      outcome: "SUCCESS",
    });
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

async function runSchedulerLoop() {
  logApplicationEvent({
    level: "INFO",
    event: "scheduler.started",
    message: `Scheduler daemon started with ID: ${SCHEDULER_ID} (${SCHEDULED_TASKS.length} tasks registered)`,
    actorReference: SCHEDULER_ID,
    outcome: "SUCCESS",
  });

  const TICK_INTERVAL_MS = 5_000;

  while (!isShuttingDown) {
    const now = Date.now();

    for (const task of SCHEDULED_TASKS) {
      if (isShuttingDown) break;

      if (now - task.lastRunAt >= task.intervalMs) {
        if (task.name === "expire-report-artifacts" || task.name === "generate-report-jobs") {
          const isProd = process.env.VERCEL_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production" || isActualProductionInstance();
          if (isProd) {
            const state = await resolveReportingActivationState({ db: prisma }).catch(() => null);
            if (!state?.active) { task.lastRunAt = now; continue; }
          }
        }
        if (task.name === "expire-developer-api-credentials" || task.name === "deliver-developer-webhooks") {
          const state = await resolveDeveloperApiActivationState({ db: prisma }).catch(() => null);
          if (!state?.active) { task.lastRunAt = now; continue; }
        }
        if (task.name === "process-subscription-renewals" && !(await resolveSubscriptionsGovernedReady({ db: prisma }).catch(() => false))) {
          task.lastRunAt = now; continue;
        }
        if (task.name === "process-promoter-qualifications" && !(await resolvePromotersGovernedReady({ db: prisma }).catch(() => false))) {
          task.lastRunAt = now; continue;
        }
        if (task.name === "process-valid-click-charges" && !(await resolveAdvertisingGovernedReady({ db: prisma }).catch(() => false))) {
          task.lastRunAt = now; continue;
        }
        task.lastRunAt = now;
        runningTaskCount += 1;

        // Fire and track processor execution asynchronously with lease protection
        executeRegisteredProcessor({
          name: task.name,
          mode: "APPLY",
          operationId: `SCHED-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        })
          .then((result) => {
            logApplicationEvent({
              level: "INFO",
              event: "scheduler.task_completed",
              message: `Task '${task.name}' completed (${result.itemsCompleted} items completed, ${result.itemsSkipped} skipped).`,
              actorReference: SCHEDULER_ID,
              resourceReference: task.name,
              outcome: "SUCCESS",
            });
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            // "Active unexpired lease" is normal in a multi-replica scheduler cluster and is logged at debug/info
            if (message.includes("Active unexpired lease") || message.includes("Concurrent lease acquisition")) {
              logApplicationEvent({
                level: "DEBUG",
                event: "scheduler.task_lease_skipped",
                message: `Task '${task.name}' skipped: active lease held by peer replica.`,
                actorReference: SCHEDULER_ID,
                resourceReference: task.name,
                outcome: "SUCCESS",
              });
            } else {
              logApplicationEvent({
                level: "WARN",
                event: "scheduler.task_error",
                message: `Task '${task.name}' failed: ${message}`,
                actorReference: SCHEDULER_ID,
                resourceReference: task.name,
                outcome: "FAILURE",
              });
            }
          })
          .finally(() => {
            runningTaskCount = Math.max(0, runningTaskCount - 1);
          });
      }
    }

    if (isShuttingDown) break;
    await new Promise((resolve) => setTimeout(resolve, TICK_INTERVAL_MS));
  }
}

setupSignalHandlers();
runSchedulerLoop().catch((err) => {
  console.error("Fatal scheduler error:", err);
  process.exit(1);
});
