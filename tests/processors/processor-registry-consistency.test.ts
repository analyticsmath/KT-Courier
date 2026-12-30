import { describe, expect, it, vi } from "vitest";
import {
  PROCESSOR_REGISTRY,
  type ProcessorName,
  type ImplementedProcessorName,
} from "@/lib/processors/processor-registry";
import {
  PROCESSOR_HANDLERS,
  getProcessorInventory,
  executeRegisteredProcessor,
} from "@/lib/processors/processor-service";
import { completeProcessorRun, listProcessorRuns } from "@/lib/processors/lease-authority";

const dryRunDb = vi.hoisted(() => ({
  storeEarning: { findMany: vi.fn(async () => []), update: vi.fn() },
  payment: { findMany: vi.fn(async () => []) },
  paymentVerifiedEventIntent: {
    findMany: vi.fn(async () => []),
    update: vi.fn(),
  },
  subscriptionBillingCycle: { findMany: vi.fn(async () => []) },
  developerWebhookDelivery: { count: vi.fn(async () => 0) },
  reportJob: { findMany: vi.fn(async () => []) },
  reportExportArtifact: { findMany: vi.fn(async () => []) },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: dryRunDb }));
vi.mock("@/lib/processors/lease-authority", () => ({
  acquireProcessorLease: vi.fn(async () => ({
    acquired: true,
    operationId: "dry-run-operation",
  })),
  completeProcessorRun: vi.fn(async () => true),
  listProcessorRuns: vi.fn(async () => []),
}));

describe("Workstream A: Processor Registry and Compile-Time Closure", () => {
  it("refuses a successful dry-run result when the processor lease was lost", async () => {
    vi.mocked(completeProcessorRun).mockResolvedValueOnce(false);
    await expect(executeRegisteredProcessor({ name: "consume-verified-payment-events", mode: "DRY_RUN" })).rejects.toThrow("PROCESSOR_LEASE_LOST");
  });
  it("enforces all registered processors have required metadata and status", () => {
    const entries = Object.entries(PROCESSOR_REGISTRY) as Array<
      [ProcessorName, (typeof PROCESSOR_REGISTRY)[ProcessorName]]
    >;
    expect(entries.length).toBeGreaterThanOrEqual(19);

    for (const [key, proc] of entries) {
      expect(proc.name).toBe(key);
      expect(proc.version).toBeDefined();
      expect(proc.purpose).toBeDefined();
      expect(["CRON", "EVENT", "MANUAL"]).toContain(proc.triggerType);
      expect(proc.classification).toBeDefined();
      expect(typeof proc.leaseRequired).toBe("boolean");
      expect(typeof proc.defaultPartition).toBe("string");
      expect(typeof proc.defaultBatchSize).toBe("number");
      expect(typeof proc.maxBatchSize).toBe("number");
      expect(typeof proc.maxExecutionDurationSeconds).toBe("number");
      expect(typeof proc.dryRunSupported).toBe("boolean");
      expect(typeof proc.manualExecutionAllowed).toBe("boolean");
      expect(proc.requiredPermission).toBeDefined();
      expect(proc.operationalOwnerCategory).toBeDefined();
      expect(["IMPLEMENTED", "DISABLED"]).toContain(proc.status);
    }
  });

  it("satisfies compile-time closure: every IMPLEMENTED processor has a concrete handler", () => {
    const allProcessors = Object.values(PROCESSOR_REGISTRY) as Array<
      (typeof PROCESSOR_REGISTRY)[ProcessorName]
    >;
    const implementedNames = allProcessors
      .filter((p) => p.status === "IMPLEMENTED")
      .map((p) => p.name as ImplementedProcessorName);

    expect(implementedNames.length).toBeGreaterThanOrEqual(8);

    for (const name of implementedNames) {
      expect(PROCESSOR_HANDLERS[name]).toBeDefined();
      expect(typeof PROCESSOR_HANDLERS[name]).toBe("function");
    }
  });

  it("has a handler for every registered processor", () => {
    for (const processor of Object.values(PROCESSOR_REGISTRY)) {
      expect(processor.status).toBe("IMPLEMENTED");
      expect(PROCESSOR_HANDLERS[processor.name as ImplementedProcessorName]).toBeTypeOf("function");
    }
  });

  it("keeps DRY_RUN business records and financial effects unchanged while retaining operational lease authority", async () => {
    const result = await executeRegisteredProcessor({
      name: "release-mature-store-earnings",
      mode: "DRY_RUN",
      batchSize: 10,
    });

    expect(result.success).toBe(true);
    expect(result.mode).toBe("DRY_RUN");
    expect(result.itemsClaimed).toBe(0);
    expect(result.itemsCompleted).toBe(0);
    expect(result.itemsRetried).toBe(0);
    expect(result.safeSummary).toContain("[DRY_RUN]");

    const paymentResult = await executeRegisteredProcessor({
      name: "consume-verified-payment-events",
      mode: "DRY_RUN",
      batchSize: 10,
    });

    expect(paymentResult.success).toBe(true);
    expect(paymentResult.mode).toBe("DRY_RUN");
    expect(dryRunDb.paymentVerifiedEventIntent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 10,
      where: expect.objectContaining({
        eventType: "PAYMENT_SUCCEEDED_VERIFIED",
        deliveries: { none: { consumer: "PAYMENT_SUCCESS_DISPATCH_V1", status: { in: ["COMPLETED", "RECONCILIATION_REQUIRED"] } } },
      }),
    }));
    expect(dryRunDb.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 10,
      where: expect.objectContaining({ status: "SUCCEEDED", successWebhookEventId: null, successLedgerJournalId: { not: null } }),
    }));
    expect(paymentResult.itemsClaimed).toBe(0);
    expect(paymentResult.itemsCompleted).toBe(0);
    expect(paymentResult.safeSummary).toContain("[DRY_RUN]");
    expect(dryRunDb.storeEarning.update).not.toHaveBeenCalled();
    expect(dryRunDb.paymentVerifiedEventIntent.update).not.toHaveBeenCalled();
    expect(dryRunDb.$transaction).not.toHaveBeenCalled();

    for (const dryOnlyName of [
      "process-subscription-renewals",
      "deliver-developer-webhooks",
      "generate-report-jobs",
      "expire-report-artifacts",
    ] as const) {
      const r = await executeRegisteredProcessor({
        name: dryOnlyName,
        mode: "DRY_RUN",
        batchSize: 5,
      });
      expect(r.success).toBe(true);
      expect(r.mode).toBe("DRY_RUN");
      expect(r.itemsClaimed).toBe(0);
      expect(r.itemsCompleted).toBe(0);
      expect(r.safeSummary).toContain("[DRY_RUN]");
    }
    expect(dryRunDb.$transaction).not.toHaveBeenCalled();
  });
});

describe("Processor inventory history", () => {
  it("retains an older payment processor run independently of busy jobs", async () => {
    const run = { jobName: "apply-paystack-webhook-events", status: "APPLY_COMPLETED", startedAt: new Date("2026-10-23T01:00:00Z") };
    vi.mocked(listProcessorRuns).mockImplementation(async name => (name === run.jobName ? [run] : []) as Awaited<ReturnType<typeof listProcessorRuns>>);
    try {
      const inventory = await getProcessorInventory();
      expect(inventory.find(item => item.name === run.jobName)?.lastRun).toMatchObject(run);
      expect(listProcessorRuns).toHaveBeenCalledWith(run.jobName, 1);
      expect(inventory.find(item => item.name === "scan-payment-reconciliation")?.lastRun).toBeNull();
    } finally { vi.mocked(listProcessorRuns).mockReset().mockResolvedValue([]); }
  });
  it("does not turn a database failure into never-run evidence", async () => {
    vi.mocked(listProcessorRuns).mockRejectedValue(new Error("DATABASE_UNAVAILABLE"));
    try { await expect(getProcessorInventory()).rejects.toThrow("DATABASE_UNAVAILABLE"); }
    finally { vi.mocked(listProcessorRuns).mockReset().mockResolvedValue([]); }
  });
});
