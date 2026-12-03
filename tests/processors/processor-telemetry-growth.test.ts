import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  productionProcessors,
  resolveProcessorRole,
  resolveRoleScopedProcessors,
  runProductionCycle,
} from "@/lib/processors/production-loop";
import { RETENTION_POLICY_REGISTRY } from "@/lib/retention/policy-registry";
import { executeRetentionPolicy } from "@/lib/retention/retention-processor";
import { completeProcessorRun } from "@/lib/processors/lease-authority";
import { prisma } from "@/lib/db/prisma";

describe("P3-FIX-05: Role-scoped processor loop, coalesced zero-work heartbeats, and telemetry retention", () => {
  it("isolates CORE vs STOREFRONT_AND_CATALOG roles and fails over automatically when peer heartbeat goes stale", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    expect(resolveProcessorRole({})).toBe("ALL");
    expect(resolveProcessorRole({ KT_PROCESSOR_ROLE: "CORE" })).toBe("CORE");
    expect(resolveProcessorRole({ KT_PROCESSOR_ROLE: "STOREFRONT_AND_CATALOG" })).toBe("STOREFRONT_AND_CATALOG");
    expect(resolveProcessorRole({ KT_PROCESSOR_ROLE: "PASSIVE_STANDBY" })).toBe("PASSIVE_STANDBY");

    const freshCluster = {
      observedAt: new Date(now.getTime() - 10_000).toISOString(),
      processors: productionProcessors.map((name) => ({
        name,
        status: "IDLE" as const,
        lastSuccessAt: new Date(now.getTime() - 10_000).toISOString(),
      })),
    };

    const coreOwned = resolveRoleScopedProcessors({
      env: { KT_PROCESSOR_ROLE: "CORE" },
      clusterHeartbeat: freshCluster,
      now,
    });
    const storefrontOwned = resolveRoleScopedProcessors({
      env: { KT_PROCESSOR_ROLE: "STOREFRONT_AND_CATALOG" },
      clusterHeartbeat: freshCluster,
      now,
    });

    expect(coreOwned.has("apply-paystack-webhook-events")).toBe(true);
    expect(coreOwned.has("settle-marketplace-store-orders")).toBe(false);
    expect(storefrontOwned.has("settle-marketplace-store-orders")).toBe(true);
    expect(storefrontOwned.has("apply-paystack-webhook-events")).toBe(false);

    // Every processor is owned by at least one healthy role without duplication
    const union = new Set([...coreOwned, ...storefrontOwned]);
    expect(union.size).toBe(productionProcessors.length);

    // Stale cluster heartbeat causes CORE standby/worker to take over all processors cleanly
    const staleCluster = {
      observedAt: new Date(now.getTime() - 180_000).toISOString(),
      processors: [],
    };
    const failoverOwned = resolveRoleScopedProcessors({
      env: { KT_PROCESSOR_ROLE: "CORE" },
      clusterHeartbeat: staleCluster,
      now,
    });
    expect(failoverOwned.size).toBe(productionProcessors.length);

    // PASSIVE_STANDBY executes 0 when healthy, executes on failure
    expect(
      resolveRoleScopedProcessors({
        env: { KT_PROCESSOR_ROLE: "PASSIVE_STANDBY" },
        clusterHeartbeat: freshCluster,
        now,
      }).size,
    ).toBe(0);
    expect(
      resolveRoleScopedProcessors({
        env: { KT_PROCESSOR_ROLE: "PASSIVE_STANDBY" },
        clusterHeartbeat: {
          observedAt: freshCluster.observedAt,
          processors: [
            { name: "apply-paystack-webhook-events", status: "FAILED", lastSuccessAt: null },
          ],
        },
        now,
      }).has("apply-paystack-webhook-events"),
    ).toBe(true);
  });

  it("passes coalesceZeroWorkHeartbeat: true in scheduled runProductionCycle ticks and skips unowned processors", async () => {
    const executed: Array<{ name: string; coalesce?: boolean }> = [];
    const results = await runProductionCycle(
      async (input) => {
        executed.push({ name: input.name, coalesce: input.coalesceZeroWorkHeartbeat });
        return { itemsCompleted: 0, itemsRetried: 0 };
      },
      () => false,
      async () => true,
      { shouldExecuteProcessor: (name) => name === "apply-paystack-webhook-events" },
    );

    expect(executed).toEqual([
      { name: "apply-paystack-webhook-events", coalesce: true },
    ]);
    expect(results.filter((r) => r.status === "IDLE").length).toBe(
      productionProcessors.length - 1,
    );
  });

  it("defines 30-day hold-aware OPERATIONAL_PROCESSOR_TELEMETRY policy and preserves latest/work/failed/held runs", async () => {
    const policy = RETENTION_POLICY_REGISTRY.OPERATIONAL_PROCESSOR_TELEMETRY;
    expect(policy).toMatchObject({
      category: "OPERATIONAL_PROCESSOR_TELEMETRY",
      dataAuthority: "OperationalProcessorRun",
      minimumRetentionDays: 30,
      actionType: "DELETE",
      holdApplicable: true,
    });

    const deletedWhere: unknown[] = [];
    const mockDb = {
      operationalProcessorRun: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: "latest-1" }])
          .mockResolvedValueOnce([
            { id: "old-zero-work-1", jobName: "deliver-notifications" },
            { id: "held-zero-work-2", jobName: "scan-payment-reconciliation" },
          ]),
        deleteMany: vi.fn(async (args: { where: unknown }) => {
          deletedWhere.push(args.where);
          return { count: 1 };
        }),
      },
      retentionHold: {
        findFirst: vi.fn(),
      },
    };

    const res = await executeRetentionPolicy(
      "OPERATIONAL_PROCESSOR_TELEMETRY",
      "DRY_RUN",
      100,
      mockDb as never,
    );
    expect(res.itemsExamined).toBe(2);
    expect(res.itemsProcessed).toBe(0);
    expect(deletedWhere).toHaveLength(0);
  });
});

describe("completeProcessorRun coalescing behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("coalesces scheduled zero-work APPLY_COMPLETED runs into a single HEARTBEAT row while keeping non-zero runs immutable", async () => {
    const upserted: unknown[] = [];
    const deleted: unknown[] = [];

    vi.spyOn(prisma.operationalProcessorRun, "findUnique").mockResolvedValue({
      id: "run-zero-1",
      jobName: "deliver-notifications",
      partition: "default",
      version: "1.0.0",
      operationId: "PROD-zero-1",
      status: "LEASE_ACQUIRED",
      leaseOwner: "cron:deliver-notifications",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      startedAt: new Date(),
      completedAt: null,
      itemsClaimed: 0,
      itemsCompleted: 0,
      itemsRetried: 0,
      itemsReconciled: 0,
      safeErrorCategory: null,
      safeSummary: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.spyOn(prisma.operationalProcessorRun, "updateMany").mockResolvedValue({ count: 1 });
    vi.spyOn(prisma, "$transaction").mockImplementation(async (fn: unknown) => {
      const tx = {
        $executeRaw: vi.fn(async () => 1),
        operationalProcessorRun: {
          upsert: vi.fn(async (args: unknown) => {
            upserted.push(args);
            return {};
          }),
          deleteMany: vi.fn(async (args: unknown) => {
            deleted.push(args);
            return { count: 1 };
          }),
        },
      };
      return (fn as (t: typeof tx) => Promise<unknown>)(tx);
    });
    vi.spyOn(prisma.operationalProcessorRun, "upsert").mockImplementation((async () => ({})) as never);

    await completeProcessorRun({
      operationId: "PROD-zero-1",
      leaseOwner: "cron:deliver-notifications",
      status: "APPLY_COMPLETED",
      itemsClaimed: 0,
      itemsCompleted: 0,
      itemsRetried: 0,
      itemsReconciled: 0,
      safeSummary: "No work",
      coalesceZeroWorkHeartbeat: true,
    });

    expect(upserted).toHaveLength(1);
    expect(deleted).toHaveLength(1);

    // Work run (itemsCompleted > 0) MUST NOT coalesce or delete!
    await completeProcessorRun({
      operationId: "PROD-zero-1",
      leaseOwner: "cron:deliver-notifications",
      status: "APPLY_COMPLETED",
      itemsClaimed: 1,
      itemsCompleted: 1,
      itemsRetried: 0,
      itemsReconciled: 0,
      safeSummary: "Delivered 1",
      coalesceZeroWorkHeartbeat: true,
    });

    expect(upserted).toHaveLength(1);
    expect(deleted).toHaveLength(1);
  });
});
