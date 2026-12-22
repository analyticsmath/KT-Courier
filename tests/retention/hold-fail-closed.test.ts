import { beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateRetentionHolds } from "@/lib/retention/hold-evaluator";

const doubles = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/lib/operations/phase5-repository", () => ({ phase5Repository: { retentionHold: { findMany: doubles.findMany } } }));

beforeEach(() => vi.resetAllMocks());

describe("retention authority", () => {
  it("does not interpret a database outage as permission to delete", async () => {
    doubles.findMany.mockRejectedValue(new Error("database unavailable"));
    expect(await evaluateRetentionHolds({ subjectType: "User", subjectReference: "user-1" })).toEqual({ hasHold: true, activeHoldReason: "RETENTION_HOLD_LOOKUP_UNAVAILABLE", holdCount: 0 });
  });
  it("matches model and enum subjects and inherited references in a single lookup", async () => {
    doubles.findMany.mockResolvedValue([{ reasonCode: "OPEN_DISPUTE" }]);
    expect(await evaluateRetentionHolds({ subjectType: "PROOF_OF_DELIVERY", subjectReference: "parent:child" })).toMatchObject({ hasHold: true, activeHoldReason: "OPEN_DISPUTE" });
    expect(doubles.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        subjectType: { in: expect.arrayContaining(["ProofOfDelivery", "PROOF_OF_DELIVERY"]) },
        subjectReference: { in: ["parent:child", "parent"] },
        releasedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
      }),
    }));
  });
  it("permits an operation only following a successful empty lookup", async () => {
    doubles.findMany.mockResolvedValue([]);
    expect(await evaluateRetentionHolds({ subjectType: "Driver", subjectReference: "driver-1" })).toEqual({ hasHold: false, holdCount: 0 });
  });
});
