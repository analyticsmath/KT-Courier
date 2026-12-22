import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ policy: vi.fn(), query: vi.fn(), execute: vi.fn(), holds: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $queryRaw: mocks.query } }));
vi.mock("@/lib/retention/hold-evaluator", () => ({ evaluateRetentionHolds: mocks.holds }));
vi.mock("@/lib/retention/privacy-retention.service", () => {
  class RetentionError extends Error { constructor(public code: string) { super(code); } }
  return { RetentionError, executeRetentionTarget: mocks.execute, resolveRetentionPolicy: mocks.policy };
});
import { previewPrivateMediaRetention, runPrivacyRetentionWorker } from "@/lib/retention/privacy-retention-worker";
import { RetentionError } from "@/lib/retention/privacy-retention.service";
const candidate = { id: "object", publicReference: "PMO-1", createdAt: new Date(0), ownerId: "owner", ownerType: "USER" };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.policy.mockResolvedValue({ id: "policy", publicReference: "RTP-1", retentionDays: 90, action: "DELETE" }); mocks.query.mockResolvedValue([candidate]); mocks.holds.mockResolvedValue({ hasHold: false }); mocks.execute.mockResolvedValue({ status: "COMPLETED" });
});
describe("retention preview and execution candidate alignment", () => {
  it("reports no effective policy without performing a database candidate scan", async () => {
    mocks.policy.mockRejectedValue(new RetentionError("RETENTION_POLICY_NOT_FOUND"));
    expect(await previewPrivateMediaRetention()).toMatchObject({ status: "NO_EFFECTIVE_POLICY", examined: 0 });
    expect(mocks.query).not.toHaveBeenCalled(); expect(mocks.execute).not.toHaveBeenCalled();
  });
  it("reports eligible, held and unknown distinctly, without writing any execution claim", async () => {
    mocks.query.mockResolvedValue([candidate, { ...candidate, publicReference: "PMO-2" }, { ...candidate, publicReference: "PMO-3" }]);
    mocks.holds.mockImplementation(async ({ subjectReference }) => subjectReference === "PMO-2" ? { hasHold: true, activeHoldReason: "DISPUTE" } : subjectReference === "PMO-3" ? { hasHold: true, activeHoldReason: "RETENTION_HOLD_LOOKUP_UNAVAILABLE" } : { hasHold: false });
    expect(await previewPrivateMediaRetention()).toMatchObject({ status: "HOLD_LOOKUP_INCOMPLETE", examined: 3, eligible: 1, held: 1, unknown: 1, policyReference: "RTP-1", limit: 50 });
    expect(mocks.execute).not.toHaveBeenCalled();
    const sql = mocks.query.mock.calls[0][0].sql as string;
    expect(sql).toContain("IS DISTINCT FROM"); expect(sql).toContain("m.\"purpose\" = 'OTHER'");
    expect(sql).not.toContain("NOT EXISTS");
  });
  it("skips already-held rows and active avatars when picking an apply batch", async () => {
    expect(await runPrivacyRetentionWorker({ operationId: "processor-cycle" })).toMatchObject({ examined: 1, outcomes: [{ status: "COMPLETED" }] });
    const sql = mocks.query.mock.calls[0][0].sql as string;
    expect(sql).toContain("NOT EXISTS"); expect(sql).toContain("IS DISTINCT FROM");
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({ resourceReference: candidate.publicReference, subjectReference: candidate.ownerId, operationId: "processor-cycle:object" }));
  });
});
