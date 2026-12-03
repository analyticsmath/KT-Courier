import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { phase5Reference, safeOperationalText } from "@/lib/operations/phase5-repository";
import { getRegisteredProcessor } from "./processor-registry";

export type ProcessorRunStatus =
  | "REQUESTED"
  | "LEASE_ACQUIRED"
  | "RUNNING"
  | "DRY_RUN_COMPLETED"
  | "APPLY_COMPLETED"
  | "APPLY_PARTIAL"
  | "FAILED"
  | "CANCELLED"
  | "LEASE_LOST";

export interface AcquireLeaseParams {
  jobName: string;
  partition?: string;
  leaseOwner: string;
  leaseDurationSeconds?: number;
  operationId?: string;
  mode?: "DRY_RUN" | "APPLY";
}

export interface AcquireLeaseResult {
  acquired: boolean;
  runId?: string;
  operationId?: string;
  jobName: string;
  partition: string;
  leaseOwner: string;
  leaseExpiresAt?: string;
  reason?: string;
}

export interface CompleteRunParams {
  operationId: string;
  leaseOwner: string;
  status: "DRY_RUN_COMPLETED" | "APPLY_COMPLETED" | "APPLY_PARTIAL" | "FAILED" | "CANCELLED";
  itemsClaimed?: number;
  itemsCompleted?: number;
  itemsRetried?: number;
  itemsReconciled?: number;
  safeErrorCategory?: string;
  safeSummary?: string;
  coalesceZeroWorkHeartbeat?: boolean;
}

/**
 * Acquires an atomic, distributed lease for a processor run.
 * Uses PostgreSQL transaction-scoped advisory locks to ensure that concurrent
 * workers or schedulers cannot race to acquire the same singleton workload.
 */
export async function acquireProcessorLease(params: AcquireLeaseParams): Promise<AcquireLeaseResult> {
  const processor = getRegisteredProcessor(params.jobName);
  const partition = params.partition ?? processor?.defaultPartition ?? "default";
  const leaseOwner = safeOperationalText(params.leaseOwner, 80);
  const now = new Date();
  const duration = params.leaseDurationSeconds ?? processor?.maxExecutionDurationSeconds ?? 180;
  const leaseExpiresAt = new Date(now.getTime() + duration * 1000);
  const operationId = params.operationId ?? phase5Reference("RUN");
  const lockKey = `processor_lease:${params.jobName}:${partition}`;

  try {
    return await prisma.$transaction(async (tx) => {
      // Acquire PostgreSQL advisory transaction lock to serialize lease attempts for this job+partition
      const lockRows = await tx.$queryRaw<{ locked: boolean }[]>(
        Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) as "locked"`,
      );
      const isLocked = lockRows[0]?.locked ?? true;
      if (!isLocked) {
        return {
          acquired: false,
          jobName: params.jobName,
          partition,
          leaseOwner,
          reason: `Concurrent lease acquisition in progress for ${params.jobName}:${partition}`,
        };
      }

      // Serialize reclamation with heartbeat/completion writes as well as other
      // acquisitions. The advisory lock alone does not protect those row writes.
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "OperationalProcessorRun" WHERE "jobName" = ${params.jobName} AND "partition" = ${partition} AND "status" IN ('LEASE_ACQUIRED', 'RUNNING') ORDER BY "startedAt" DESC FOR UPDATE`);
      // Check existing active lease for jobName + partition
      const activeRuns = await tx.operationalProcessorRun.findMany({
        where: {
          jobName: params.jobName,
          partition,
          status: { in: ["LEASE_ACQUIRED", "RUNNING"] },
        },
        orderBy: { startedAt: "desc" },
        take: 5,
      });

      for (const activeRun of activeRuns) {
        const expiresAt = activeRun.leaseExpiresAt ? new Date(String(activeRun.leaseExpiresAt)) : null;
        if (expiresAt && expiresAt > now) {
          return {
            acquired: false,
            jobName: params.jobName,
            partition,
            leaseOwner,
            reason: `Active unexpired lease held by ${activeRun.leaseOwner} until ${expiresAt.toISOString()}`,
          };
        } else if (activeRun.id) {
          // Expired lease - reclaim it atomically
          await tx.operationalProcessorRun.update({
            where: { id: String(activeRun.id) },
            data: { status: "LEASE_LOST", safeSummary: "Lease expired and was reclaimed" },
          });
        }
      }

      // Create new lease run record
      const newRun = await tx.operationalProcessorRun.create({
        data: {
          jobName: params.jobName,
          partition,
          version: processor?.version ?? "1.0.0",
          operationId,
          status: "LEASE_ACQUIRED",
          leaseOwner,
          leaseExpiresAt,
          startedAt: now,
          itemsClaimed: 0,
          itemsCompleted: 0,
          itemsRetried: 0,
          itemsReconciled: 0,
          safeSummary: `Acquired lease for ${params.mode ?? "APPLY"} mode`,
        },
      });

      return {
        acquired: true,
        runId: String(newRun.id),
        operationId: String(newRun.operationId),
        jobName: params.jobName,
        partition,
        leaseOwner,
        leaseExpiresAt: leaseExpiresAt.toISOString(),
      };
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  } catch (err) {
    return {
      acquired: false,
      jobName: params.jobName,
      partition,
      leaseOwner,
      reason: err instanceof Error ? err.message : "Database transaction failure during lease acquisition",
    };
  }
}

export async function heartbeatProcessorLease(operationId: string, leaseOwner: string, extendSeconds = 120): Promise<boolean> {
  if (!Number.isSafeInteger(extendSeconds) || extendSeconds <= 0) return false;
  const now = new Date();
  // Re-evaluate ownership/status/expiry in the write itself. A reclaimed or
  // completed lease must never be revived by an earlier worker's heartbeat.
  const result = await prisma.operationalProcessorRun.updateMany({
    where: { operationId, leaseOwner, status: { in: ["LEASE_ACQUIRED", "RUNNING"] }, leaseExpiresAt: { gt: now } },
    data: { leaseExpiresAt: new Date(now.getTime() + extendSeconds * 1000), status: "RUNNING" },
  });
  return result.count === 1;
}

export async function completeProcessorRun(params: CompleteRunParams): Promise<boolean> {
  const run = await prisma.operationalProcessorRun.findUnique({ where: { operationId: params.operationId } });
  if (!run) return false;

  // Stale owner safety check
  if (run.leaseOwner && run.leaseOwner !== params.leaseOwner) {
    throw new Error(`Stale lease owner '${params.leaseOwner}' cannot complete run owned by '${run.leaseOwner}'.`);
  }

  const now = new Date();
  const itemsClaimed = params.itemsClaimed ?? Number(run.itemsClaimed ?? 0);
  const itemsCompleted = params.itemsCompleted ?? Number(run.itemsCompleted ?? 0);
  const itemsRetried = params.itemsRetried ?? Number(run.itemsRetried ?? 0);
  const itemsReconciled = params.itemsReconciled ?? Number(run.itemsReconciled ?? 0);
  const safeErrorCategory = params.safeErrorCategory ? safeOperationalText(params.safeErrorCategory, 80) : null;
  const safeSummary = params.safeSummary ? safeOperationalText(params.safeSummary, 256) : null;

  const result = await prisma.operationalProcessorRun.updateMany({
    where: { id: run.id, operationId: params.operationId, leaseOwner: params.leaseOwner, status: { in: ["LEASE_ACQUIRED", "RUNNING"] }, leaseExpiresAt: { gt: now } },
    data: {
      status: params.status,
      completedAt: now,
      itemsClaimed,
      itemsCompleted,
      itemsRetried,
      itemsReconciled,
      safeErrorCategory,
      safeSummary,
      leaseExpiresAt: null, // release lease
    },
  });
  if (result.count !== 1) return false;

  const isCoalesceableZeroWork =
    params.coalesceZeroWorkHeartbeat === true &&
    params.status === "APPLY_COMPLETED" &&
    !safeErrorCategory &&
    itemsClaimed === 0 &&
    itemsCompleted === 0 &&
    itemsRetried === 0 &&
    itemsReconciled === 0 &&
    !String(params.operationId).startsWith("MAN");

  if (
    isCoalesceableZeroWork &&
    typeof prisma.$transaction === "function" &&
    typeof prisma.operationalProcessorRun?.upsert === "function"
  ) {
    const partition = run.partition ?? "default";
    const heartbeatOpId = `HEARTBEAT:${run.jobName}:${partition}`;
    await prisma.$transaction(async (tx) => {
      if (typeof tx.$executeRaw === "function") {
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${heartbeatOpId}))`,
        );
      }
      await tx.operationalProcessorRun.upsert({
        where: { operationId: heartbeatOpId },
        create: {
          jobName: run.jobName,
          partition,
          version: run.version,
          operationId: heartbeatOpId,
          status: "APPLY_COMPLETED",
          leaseOwner: params.leaseOwner,
          leaseExpiresAt: null,
          startedAt: run.startedAt,
          completedAt: now,
          itemsClaimed: 0,
          itemsCompleted: 0,
          itemsRetried: 0,
          itemsReconciled: 0,
          safeErrorCategory: null,
          safeSummary,
        },
        update: {
          version: run.version,
          status: "APPLY_COMPLETED",
          leaseOwner: params.leaseOwner,
          leaseExpiresAt: null,
          startedAt: run.startedAt,
          completedAt: now,
          safeErrorCategory: null,
          safeSummary,
        },
      });
      if (params.operationId !== heartbeatOpId && typeof tx.operationalProcessorRun?.deleteMany === "function") {
        await tx.operationalProcessorRun.deleteMany({
          where: { id: run.id, operationId: params.operationId },
        });
      }
    }).catch(() => {});
  }

  return true;
}

export async function listProcessorRuns(jobName?: string, limit = 50) {
  const where = jobName ? { jobName } : {};
  return prisma.operationalProcessorRun.findMany({
    where,
    orderBy: { startedAt: "desc" },
    take: Math.min(limit, 100),
  });
}
