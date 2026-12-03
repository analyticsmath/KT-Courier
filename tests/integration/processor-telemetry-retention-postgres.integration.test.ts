import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { acquireProcessorLease, completeProcessorRun } from "@/lib/processors/lease-authority";
import { createRetentionHold, releaseRetentionHold } from "@/lib/retention/hold-evaluator";
import { executeRetentionPolicy } from "@/lib/retention/retention-processor";

function requireDisposableIntegrationDb() {
  const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/absent");
  if (
    process.env.NODE_ENV === "production" ||
    process.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS !== "1" ||
    !["/kt_launch_test", "/kt_courier_test"].includes(url.pathname) ||
    !["localhost", "127.0.0.1"].includes(url.hostname)
  ) {
    throw new Error("Isolated disposable CI or launch PostgreSQL database required.");
  }
}

describe("real PostgreSQL OperationalProcessorRun coalescing and OPERATIONAL_PROCESSOR_TELEMETRY retention", () => {
  beforeAll(() => {
    requireDisposableIntegrationDb();
  });

  beforeEach(async () => {
    await prisma.operationalProcessorRun.deleteMany({
      where: { jobName: { in: ["pg-test-coalesce", "pg-test-retention"] } },
    });
  });

  afterAll(async () => {
    await prisma.operationalProcessorRun.deleteMany({
      where: { jobName: { in: ["pg-test-coalesce", "pg-test-retention"] } },
    });
    await prisma.$disconnect();
  });

  it("retains bounded zero-work heartbeat rows while keeping work/failure/held/latest runs intact", async () => {
    const now = new Date();
    const oldDate = new Date(now.getTime() - 45 * 86_400_000);
    const recentDate = new Date(now.getTime() - 5 * 86_400_000);

    // Simulate direct coalescing rows cleanly via Prisma
    await prisma.operationalProcessorRun.createMany({
      data: [
        // Eligible old zero-work telemetry row -> SHOULD BE DELETED
        {
          jobName: "pg-test-retention",
          partition: "default",
          version: "1.0.0",
          operationId: `PG-OLD-ZERO-${randomUUID()}`,
          status: "APPLY_COMPLETED",
          leaseOwner: "cron:test",
          startedAt: oldDate,
          completedAt: oldDate,
          itemsClaimed: 0,
          itemsCompleted: 0,
          itemsRetried: 0,
          itemsReconciled: 0,
        },
        // Old zero-work telemetry row for held job -> SHOULD BE HELD/PRESERVED
        {
          jobName: "pg-test-coalesce",
          partition: "held-part",
          version: "1.0.0",
          operationId: `PG-OLD-HELD-${randomUUID()}`,
          status: "APPLY_COMPLETED",
          leaseOwner: "cron:test",
          startedAt: new Date(oldDate.getTime() - 60_000),
          completedAt: new Date(oldDate.getTime() - 60_000),
          itemsClaimed: 0,
          itemsCompleted: 0,
          itemsRetried: 0,
          itemsReconciled: 0,
        },
        // Latest zero-work row on held-part (to ensure previous row isn't protected as latest)
        {
          jobName: "pg-test-coalesce",
          partition: "held-part",
          version: "1.0.0",
          operationId: `PG-LATEST-HELD-${randomUUID()}`,
          status: "APPLY_COMPLETED",
          leaseOwner: "cron:test",
          startedAt: recentDate,
          completedAt: recentDate,
          itemsClaimed: 0,
          itemsCompleted: 0,
          itemsRetried: 0,
          itemsReconciled: 0,
        },
        // Old work row (itemsCompleted > 0) -> MUST NEVER BE DELETED
        {
          jobName: "pg-test-retention",
          partition: "default",
          version: "1.0.0",
          operationId: `PG-OLD-WORK-${randomUUID()}`,
          status: "APPLY_COMPLETED",
          leaseOwner: "cron:test",
          startedAt: oldDate,
          completedAt: oldDate,
          itemsClaimed: 2,
          itemsCompleted: 2,
          itemsRetried: 0,
          itemsReconciled: 0,
        },
        // Old failure row -> MUST NEVER BE DELETED
        {
          jobName: "pg-test-retention",
          partition: "default",
          version: "1.0.0",
          operationId: `PG-OLD-FAIL-${randomUUID()}`,
          status: "FAILED",
          leaseOwner: "cron:test",
          startedAt: oldDate,
          completedAt: oldDate,
          safeErrorCategory: "UPSTREAM_TIMEOUT",
        },
        // Latest zero-work row for (pg-test-retention, default) even if old or recent -> MUST NEVER BE DELETED
        {
          jobName: "pg-test-retention",
          partition: "default",
          version: "1.0.0",
          operationId: `PG-LATEST-ZERO-${randomUUID()}`,
          status: "APPLY_COMPLETED",
          leaseOwner: "cron:test",
          startedAt: recentDate,
          completedAt: recentDate,
          itemsClaimed: 0,
          itemsCompleted: 0,
          itemsRetried: 0,
          itemsReconciled: 0,
        },
      ],
    });

    await createRetentionHold({
      subjectType: "OperationalProcessorRun",
      subjectReference: "pg-test-coalesce",
      reasonCode: "TELEMETRY_AUDIT_HOLD",
    });

    try {
      const applyResult = await executeRetentionPolicy("OPERATIONAL_PROCESSOR_TELEMETRY", "APPLY", 500);
      expect(applyResult.itemsProcessed).toBe(1);
      expect(applyResult.itemsHeld).toBeGreaterThanOrEqual(1);

      const remaining = await prisma.operationalProcessorRun.findMany({
        where: { jobName: { in: ["pg-test-retention", "pg-test-coalesce"] } },
        select: { operationId: true, status: true, itemsCompleted: true },
      });

      expect(remaining.some((r) => r.operationId.startsWith("PG-OLD-ZERO-"))).toBe(false);
      expect(remaining.some((r) => r.operationId.startsWith("PG-OLD-HELD-"))).toBe(true);
      expect(remaining.some((r) => r.operationId.startsWith("PG-OLD-WORK-"))).toBe(true);
      expect(remaining.some((r) => r.operationId.startsWith("PG-OLD-FAIL-"))).toBe(true);
      expect(remaining.some((r) => r.operationId.startsWith("PG-LATEST-ZERO-"))).toBe(true);
    } finally {
      await releaseRetentionHold({
        subjectType: "OperationalProcessorRun",
        subjectReference: "pg-test-coalesce",
        actorUserId: "test-cleanup",
      }).catch(() => {});
    }

    // Reference check for lease API exports used in production
    expect(typeof acquireProcessorLease).toBe("function");
    expect(typeof completeProcessorRun).toBe("function");
  });
});
