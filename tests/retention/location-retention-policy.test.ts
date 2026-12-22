import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db } from "@/lib/db";
import { executeRetentionPolicy } from "@/lib/retention/retention-processor";

const mocks = vi.hoisted(() => ({ policy: vi.fn(), holds: vi.fn(), find: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/retention/hold-evaluator", () => ({ evaluateRetentionHolds: mocks.holds }));
vi.mock("@/lib/retention/privacy-retention-worker", () => ({ runPrivacyRetentionWorker: vi.fn() }));
vi.mock("@/lib/retention/privacy-retention.service", () => {
  class RetentionError extends Error { constructor(public code: string) { super(code); } }
  return { RetentionError, resolveRetentionPolicy: mocks.policy, eligibleAt: () => new Date(0) };
});
import { RetentionError } from "@/lib/retention/privacy-retention.service";

const client = { driverLocationEvidence: { findMany: mocks.find, deleteMany: mocks.remove } } as unknown as typeof db;
const location = { id: "location", publicReference: "LOC-test", createdAt: new Date(0), driverProfileId: "driver", orderId: "order", order: { customerId: "customer", storeId: "store" } };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.policy.mockResolvedValue({ id: "approved-policy", retentionDays: 120, action: "DELETE" });
  mocks.find.mockResolvedValue([location]);
  mocks.remove.mockResolvedValue({ count: 1 });
  mocks.holds.mockResolvedValue({ hasHold: false });
});

describe("precise GPS retention", () => {
  it("does not select or delete GPS without an effective reviewed policy", async () => {
    mocks.policy.mockRejectedValue(new RetentionError("RETENTION_POLICY_NOT_FOUND"));
    expect(await executeRetentionPolicy("PRECISE_DRIVER_LOCATIONS", "APPLY", 10, client)).toMatchObject({ itemsProcessed: 0, safeOutcome: expect.stringContaining("No reviewed location retention policy") });
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("previews only terminal pre-custody records without associated dispute or delivery proof", async () => {
    expect(await executeRetentionPolicy("PRECISE_DRIVER_LOCATIONS", "DRY_RUN", 10, client)).toMatchObject({ itemsEligible: 1, itemsProcessed: 0 });
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ createdAt: { lte: expect.any(Date) }, order: { status: { in: ["CANCELLED", "FAILED"] }, custodyEstablishedAt: null, proofOfDelivery: null, proofEvidence: { none: {} }, deliveryAttempts: { none: {} }, claims: { none: {} } } }),
      take: 10,
    }));
    const cutoff = mocks.find.mock.calls[0][0].where.createdAt.lte as Date;
    expect(cutoff.getTime()).toBeLessThanOrEqual(Date.now() - 120 * 86_400_000);
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("honours a hold on any associated party or the location itself", async () => {
    mocks.holds.mockImplementation(async ({ subjectType }) => ({ hasHold: subjectType === "Store" }));
    expect(await executeRetentionPolicy("PRECISE_DRIVER_LOCATIONS", "APPLY", 10, client)).toMatchObject({ itemsHeld: 1, itemsProcessed: 0 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("does not execute a preview made stale by another active policy", async () => {
    mocks.policy.mockResolvedValueOnce({ id: "first", retentionDays: 120 }).mockResolvedValueOnce({ id: "second", retentionDays: 365 });
    expect(await executeRetentionPolicy("PRECISE_DRIVER_LOCATIONS", "APPLY", 10, client)).toMatchObject({ itemsFailed: 1, itemsProcessed: 0 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("rechecks the evidence scope during deletion, not merely the record id", async () => {
    expect(await executeRetentionPolicy("PRECISE_DRIVER_LOCATIONS", "APPLY", 10, client)).toMatchObject({ itemsProcessed: 1 });
    expect(mocks.remove).toHaveBeenCalledWith({ where: { ...mocks.find.mock.calls[0][0].where, id: "location" } });
  });
});
