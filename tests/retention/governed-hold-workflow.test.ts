import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ tx: vi.fn(), order: vi.fn(), user: vi.fn(), existing: vi.fn(), upsert: vi.fn(), update: vi.fn(), read: vi.fn(), incident: vi.fn(), audit: vi.fn(), evaluate: vi.fn() }));
vi.mock("@/lib/db", () => ({ runSerializableTransaction: mocks.tx }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { order: { findUnique: mocks.order }, user: { findUnique: mocks.user } } }));
vi.mock("@/lib/retention/hold-evaluator", () => ({ evaluateRetentionHolds: mocks.evaluate }));
import { createGovernedRetentionHold, releaseGovernedRetentionHold } from "@/lib/retention/governed-hold.service";
const now = new Date("2026-12-20T00:00:00Z");
const hold = { id: "hold-1", subjectType: "Order", subjectReference: "canonical-order", reasonCode: "OPEN_DISPUTE", updatedAt: now, releasedAt: null, expiresAt: null };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.order.mockResolvedValue({ id: hold.subjectReference }); mocks.user.mockResolvedValue(null);
  mocks.existing.mockResolvedValue(null); mocks.upsert.mockResolvedValue(hold); mocks.update.mockResolvedValue({ count: 1 }); mocks.read.mockResolvedValue({ ...hold, releasedAt: new Date() }); mocks.evaluate.mockResolvedValue({ hasHold: false });
  mocks.tx.mockImplementation(async work => work({
    order: { findUnique: mocks.order }, user: { findUnique: mocks.user },
    operationalIncident: { findUnique: mocks.incident },
    retentionHold: { findUnique: mocks.existing, upsert: mocks.upsert, updateMany: mocks.update, findUniqueOrThrow: mocks.read },
    adminActivityLog: { create: mocks.audit },
  }));
});
describe("admin preservation hold governance", () => {
  const create = { actorUserId: "admin", subjectType: "Order" as const, subjectReference: "KT-ORDER", reasonCode: "OPEN_DISPUTE" };
  const release = { actorUserId: "admin", subjectType: "Order", subjectReference: hold.subjectReference, expectedUpdatedAt: now, releaseReference: "DECISION-42" };
  it("resolves a public order number to the canonical retention subject, then records a durable audit", async () => {
    expect(await createGovernedRetentionHold(create)).toEqual(hold);
    expect(mocks.order).toHaveBeenCalledWith({ where: { orderNumber: create.subjectReference }, select: { id: true } });
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { subjectType: "Order", subjectReference: hold.subjectReference, reasonCode: "OPEN_DISPUTE", createdByUserId: "admin" } }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ actorUserId: "admin", entityId: hold.id, action: "CREATE" }) }));
  });
  it("refuses nonexistent, malformed, already-held and unverified resources", async () => {
    mocks.order.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(createGovernedRetentionHold(create)).rejects.toHaveProperty("code", "HOLD_RESOURCE_UNAVAILABLE");
    await expect(createGovernedRetentionHold({ ...create, subjectReference: "someone@example.test" })).rejects.toHaveProperty("code", "HOLD_VALIDATION_FAILED");
    mocks.evaluate.mockResolvedValueOnce({ hasHold: true });
    await expect(createGovernedRetentionHold(create)).rejects.toHaveProperty("code", "HOLD_ALREADY_ACTIVE");
    mocks.evaluate.mockResolvedValueOnce({ hasHold: true, activeHoldReason: "RETENTION_HOLD_LOOKUP_UNAVAILABLE" });
    await expect(createGovernedRetentionHold(create)).rejects.toHaveProperty("code", "HOLD_LOOKUP_UNAVAILABLE");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("rejects stale releases and refuses to release an unresolved security incident", async () => {
    mocks.existing.mockResolvedValueOnce({ ...hold, updatedAt: new Date(now.getTime() + 1000) });
    await expect(releaseGovernedRetentionHold(release)).rejects.toHaveProperty("code", "HOLD_CHANGED_REFRESH");
    mocks.existing.mockResolvedValueOnce({ ...hold, reasonCode: "SECURITY_INCIDENT:INC-1" });
    mocks.incident.mockResolvedValueOnce({ status: "OPEN" });
    await expect(releaseGovernedRetentionHold(release)).rejects.toHaveProperty("code", "HOLD_INCIDENT_NOT_CLOSED");
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("releases only the reviewed version and records the reason without deleting the underlying subject", async () => {
    mocks.existing.mockResolvedValue(hold);
    expect(await releaseGovernedRetentionHold(release)).toHaveProperty("releasedAt");
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: hold.id, updatedAt: now, releasedAt: null }, data: { releasedAt: expect.any(Date), releasedByUserId: "admin" } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ metadata: { subjectType: "Order", subjectReference: hold.subjectReference, releaseReference: "DECISION-42" } }) }));
  });
});
