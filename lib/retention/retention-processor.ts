import { db } from "@/lib/db";
import { evaluateRetentionHolds } from "./hold-evaluator";
import { RETENTION_POLICY_REGISTRY, type RetentionPolicyDefinition } from "./policy-registry";
import { recordAdminActivity } from "@/lib/services/admin-activity.service";
import { safeOperationalText } from "@/lib/operations/phase5-repository";
import { runPrivacyRetentionWorker } from "./privacy-retention-worker";
import { resolveRetentionPolicy, RetentionError, eligibleAt } from "./privacy-retention.service";
import type { Prisma } from "@prisma/client";

export interface RetentionRunOptions {
  mode: "DRY_RUN" | "APPLY";
  batchSize?: number;
  categories?: string[];
  actorUserId?: string;
}

export interface PolicyRunResult {
  category: string;
  actionType: string;
  itemsExamined: number;
  itemsEligible: number;
  itemsHeld: number;
  itemsProcessed: number;
  itemsFailed: number;
  safeOutcome: string;
}

export interface RetentionProcessorSummary {
  mode: "DRY_RUN" | "APPLY";
  executedAt: string;
  itemsExamined: number;
  itemsClaimed: number;
  itemsCompleted: number;
  itemsSkipped: number;
  itemsReconciled: number;
  policyResults: PolicyRunResult[];
  safeSummary: string;
}

function withTimeout<T>(promise: Promise<T>, ms = 200, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]).catch(() => fallback);
}

export async function runRetentionProcessor(options: RetentionRunOptions): Promise<RetentionProcessorSummary> {
  const mode = options.mode;
  const targetCategories = options.categories ?? Object.keys(RETENTION_POLICY_REGISTRY);
  const policyResults: PolicyRunResult[] = [];

  let totalExamined = 0;
  let totalClaimed = 0;
  let totalCompleted = 0;
  let totalSkipped = 0;
  let totalReconciled = 0;

  for (const catKey of targetCategories) {
    const policy = RETENTION_POLICY_REGISTRY[catKey];
    if (!policy) continue;

    const result = await processSinglePolicy(policy, mode, options.batchSize ?? policy.defaultBatchSize);
    policyResults.push(result);

    totalExamined += result.itemsExamined;
    if (mode === "APPLY") {
      totalClaimed += result.itemsEligible - result.itemsHeld;
      totalCompleted += result.itemsProcessed;
      totalSkipped += result.itemsHeld + (result.itemsEligible - result.itemsProcessed - result.itemsHeld);
      totalReconciled += result.itemsFailed;
    } else {
      totalSkipped += result.itemsEligible;
    }
  }

  // This shares the registered retention processor lease; policy-versioned
  // private-media targets never invent a retention duration when no policy is active.
  if (mode === "APPLY") {
    const privacyRun = await runPrivacyRetentionWorker({ operationId: `retention:${Date.now()}`, actorReference: options.actorUserId ?? "RETENTION_PROCESSOR", batchSize: options.batchSize });
    totalExamined += privacyRun.examined;
    totalClaimed += privacyRun.outcomes.length;
    totalCompleted += privacyRun.outcomes.filter((outcome) => outcome.status === "COMPLETED").length;
    totalSkipped += privacyRun.outcomes.filter((outcome) => outcome.status === "HELD" || outcome.status === "DEFERRED").length;
  }

  const safeSummary = safeOperationalText(
    `Retention ${mode}: ${totalExamined} records examined, ${totalCompleted} processed, ${totalSkipped} skipped due to holds/dry-run across ${policyResults.length} policies.`,
  );

  if (options.actorUserId && mode === "APPLY") {
    await recordAdminActivity({
      actorUserId: options.actorUserId,
      action: "STATUS_CHANGE",
      entityType: "RetentionProcessor",
      entityId: "DATA_RETENTION",
      message: `Executed data retention processor in ${mode} mode`,
      metadata: {
        mode,
        totalCompleted,
        totalExamined,
        policiesCount: policyResults.length,
      },
    }).catch(() => null);
  }

  return {
    mode,
    executedAt: new Date().toISOString(),
    itemsExamined: totalExamined,
    itemsClaimed: totalClaimed,
    itemsCompleted: totalCompleted,
    itemsSkipped: totalSkipped,
    itemsReconciled: totalReconciled,
    policyResults,
    safeSummary,
  };
}

export async function executeRetentionPolicy(
  category: string,
  mode: "DRY_RUN" | "APPLY",
  limit = 500,
  clientOverride?: typeof db,
): Promise<PolicyRunResult> {
  const policy = RETENTION_POLICY_REGISTRY[category];
  if (!policy) {
    throw new Error(`Unknown retention policy category: ${category}`);
  }
  return processSinglePolicy(policy, mode, limit, clientOverride);
}

async function processSinglePolicy(
  policy: RetentionPolicyDefinition,
  mode: "DRY_RUN" | "APPLY",
  limit: number,
  clientOverride?: typeof db,
): Promise<PolicyRunResult> {
  const targetDb = clientOverride ?? db;
  const cutoffDate = new Date(Date.now() - policy.minimumRetentionDays * 24 * 60 * 60 * 1000);

  let itemsExamined = 0;
  let itemsEligible = 0;
  let itemsHeld = 0;
  let itemsProcessed = 0;
  let itemsFailed = 0;

  try {
    switch (policy.category) {
      case "EXPIRED_SESSIONS": {
        const expiredSessions = await withTimeout(
          db.session.findMany({
            where: { expiresAt: { lt: cutoffDate } },
            select: { id: true, userId: true },
            take: Math.min(limit, 500),
          }),
          200,
          [],
        );

        itemsExamined = expiredSessions.length;
        for (const session of expiredSessions) {
          const hold = policy.holdApplicable
            ? await evaluateRetentionHolds({ subjectType: "User", subjectReference: session.userId })
            : { hasHold: false };

          if (hold.hasHold) {
            itemsHeld++;
          } else {
            itemsEligible++;
            if (mode === "APPLY") {
              await withTimeout(db.session.delete({ where: { id: session.id } }), 200, null)
                .then((res) => (res ? itemsProcessed++ : itemsFailed++));
            }
          }
        }
        break;
      }

      case "EXPIRED_EMAIL_OTPS": {
        const expiredOtps = await withTimeout(
          db.otpCode.findMany({
            where: { expiresAt: { lt: cutoffDate } },
            select: { id: true },
            take: Math.min(limit, 500),
          }),
          200,
          [],
        );

        itemsExamined = expiredOtps.length;
        itemsEligible = expiredOtps.length;
        if (mode === "APPLY" && expiredOtps.length > 0) {
          const res = await withTimeout(
            db.otpCode.deleteMany({
              where: { id: { in: expiredOtps.map((o) => o.id) } },
            }),
            200,
            { count: 0 },
          );
          itemsProcessed = res.count;
        }
        break;
      }

      case "EXPIRED_PASSWORD_RESET_TOKENS": {
        const expiredTokens = await withTimeout(
          db.passwordResetToken.findMany({
            where: { expiresAt: { lt: cutoffDate } },
            select: { id: true },
            take: Math.min(limit, 200),
          }),
          200,
          [],
        );

        itemsExamined = expiredTokens.length;
        itemsEligible = expiredTokens.length;
        if (mode === "APPLY" && expiredTokens.length > 0) {
          const res = await withTimeout(
            db.passwordResetToken.deleteMany({
              where: { id: { in: expiredTokens.map((t) => t.id) } },
            }),
            200,
            { count: 0 },
          );
          itemsProcessed = res.count;
        }
        break;
      }

      case "EXPIRED_DELIVERY_OTPS": {
        const expiredDeliveryOtps = await withTimeout(
          db.deliveryOtp.findMany({
            where: { expiresAt: { lt: cutoffDate } },
            select: { id: true, orderId: true },
            take: Math.min(limit, 200),
          }),
          200,
          [],
        );

        itemsExamined = expiredDeliveryOtps.length;
        for (const otp of expiredDeliveryOtps) {
          const hold = await evaluateRetentionHolds({ subjectType: "Order", subjectReference: otp.orderId });
          if (hold.hasHold) {
            itemsHeld++;
          } else {
            itemsEligible++;
            if (mode === "APPLY") {
              await withTimeout(db.deliveryOtp.delete({ where: { id: otp.id } }), 200, null)
                .then((res) => (res ? itemsProcessed++ : itemsFailed++));
            }
          }
        }
        break;
      }

      case "PRECISE_DRIVER_LOCATIONS": {
        // Exact GPS evidence is never purged using a bootstrap duration alone.
        // Only a reviewed effective location policy permits deletion, and
        // deliveries with custody, POD, failed attempts or disputes remain held
        // for a separate evidence lifecycle.
        let activePolicy;
        try {
          activePolicy = await resolveRetentionPolicy("LOCATION_DATA");
        } catch (error) {
          if (error instanceof RetentionError && error.code === "RETENTION_POLICY_NOT_FOUND") {
            return { category: policy.category, actionType: policy.actionType, itemsExamined: 0, itemsEligible: 0, itemsHeld: 0, itemsProcessed: 0, itemsFailed: 0, safeOutcome: "No reviewed location retention policy is effective; no GPS evidence was processed." };
          }
          throw error;
        }
        const locationCutoff = new Date(Math.min(cutoffDate.getTime(), Date.now() - Number(activePolicy.retentionDays) * 86_400_000));
        const safeScope: Prisma.DriverLocationEvidenceWhereInput = {
          createdAt: { lte: locationCutoff },
          order: {
            status: { in: ["CANCELLED", "FAILED"] },
            custodyEstablishedAt: null,
            proofOfDelivery: null,
            proofEvidence: { none: {} },
            deliveryAttempts: { none: {} },
            claims: { none: {} },
          },
        };
        const oldLocations = await targetDb.driverLocationEvidence.findMany({
          where: safeScope,
          select: { id: true, publicReference: true, createdAt: true, driverProfileId: true, orderId: true, order: { select: { customerId: true, storeId: true } } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: Math.min(limit, 500),
        });
        itemsExamined = oldLocations.length;
        for (const loc of oldLocations) {
          const holds = await Promise.all([
            evaluateRetentionHolds({ subjectType: "Order", subjectReference: loc.orderId }),
            evaluateRetentionHolds({ subjectType: "Driver", subjectReference: loc.driverProfileId }),
            evaluateRetentionHolds({ subjectType: "DriverLocationEvidence", subjectReference: loc.publicReference }),
            ...(loc.order.customerId ? [evaluateRetentionHolds({ subjectType: "User", subjectReference: loc.order.customerId })] : []),
            ...(loc.order.storeId ? [evaluateRetentionHolds({ subjectType: "Store", subjectReference: loc.order.storeId })] : []),
          ]);
          if (holds.some(hold => hold.hasHold)) {
            itemsHeld++;
            continue;
          }
          itemsEligible++;
          if (mode !== "APPLY") continue;
          const currentPolicy = await resolveRetentionPolicy("LOCATION_DATA");
          const eligible = eligibleAt(currentPolicy, loc.createdAt);
          if (activePolicy.id !== currentPolicy.id || !eligible || eligible > new Date()) {
            itemsFailed++;
            continue;
          }
          const removed = await targetDb.driverLocationEvidence.deleteMany({ where: { ...safeScope, id: loc.id } });
          if (removed.count === 1) itemsProcessed++;
          else itemsFailed++;
        }
        break;
      }

      case "OPERATIONAL_PROCESSOR_TELEMETRY": {
        if (
          typeof targetDb.operationalProcessorRun?.findMany !== "function" ||
          typeof targetDb.operationalProcessorRun?.deleteMany !== "function"
        ) {
          itemsExamined = 0;
          itemsEligible = 0;
          break;
        }
        const nowTs = new Date();
        // Protect latest run per (jobName, partition) so readiness and heartbeat probes stay intact
        const latestGroups = await withTimeout(
          targetDb.operationalProcessorRun.findMany({
            distinct: ["jobName", "partition"],
            orderBy: [{ startedAt: "desc" }, { id: "desc" }],
            select: { id: true },
          }),
          400,
          [],
        );
        const protectedIds = latestGroups.map((r) => r.id);
        const candidates = await withTimeout(
          targetDb.operationalProcessorRun.findMany({
            where: {
              status: "APPLY_COMPLETED",
              safeErrorCategory: null,
              itemsClaimed: 0,
              itemsCompleted: 0,
              itemsRetried: 0,
              itemsReconciled: 0,
              ...(protectedIds.length > 0 ? { id: { notIn: protectedIds } } : {}),
              AND: [
                { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: nowTs } }] },
                { OR: [{ completedAt: { lt: cutoffDate } }, { completedAt: null, startedAt: { lt: cutoffDate } }] },
              ],
            },
            orderBy: [{ completedAt: "asc" }, { startedAt: "asc" }],
            select: { id: true, jobName: true },
            take: Math.min(limit, 500),
          }),
          400,
          [],
        );

        itemsExamined = candidates.length;
        const heldJobs = new Map<string, boolean>();
        const deletableIds: string[] = [];
        for (const row of candidates) {
          let jobHeld = heldJobs.get(row.jobName);
          if (jobHeld === undefined) {
            const h = await evaluateRetentionHolds({
              subjectType: "OperationalProcessorRun",
              subjectReference: row.jobName,
            });
            jobHeld = h.hasHold;
            heldJobs.set(row.jobName, jobHeld);
          }
          const rowHold = jobHeld
            ? { hasHold: true }
            : await evaluateRetentionHolds({
                subjectType: "OperationalProcessorRun",
                subjectReference: row.id,
              });
          if (rowHold.hasHold) {
            itemsHeld++;
          } else {
            itemsEligible++;
            deletableIds.push(row.id);
          }
        }
        if (mode === "APPLY" && deletableIds.length > 0) {
          const res = await withTimeout(
            targetDb.operationalProcessorRun.deleteMany({
              where: { id: { in: deletableIds } },
            }),
            400,
            { count: 0 },
          );
          itemsProcessed = res.count;
        }
        break;
      }

      default: {
        itemsExamined = 0;
        itemsEligible = 0;
        break;
      }
    }
  } catch {
    itemsFailed++;
  }

  return {
    category: policy.category,
    actionType: policy.actionType,
    itemsExamined,
    itemsEligible,
    itemsHeld,
    itemsProcessed: mode === "APPLY" ? itemsProcessed : 0,
    itemsFailed,
    safeOutcome: safeOperationalText(
      `${mode} for ${policy.category}: ${itemsExamined} examined, ${itemsEligible} eligible, ${itemsHeld} held, ${itemsProcessed} processed.`,
    ),
  };
}
