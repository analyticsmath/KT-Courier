import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ lock: vi.fn(), latest: vi.fn(), create: vi.fn(), list: vi.fn(), assignee: vi.fn(), summary: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  $transaction: (fn: (tx: unknown) => unknown) => fn({ $queryRaw: f.lock, adminActivityLog: { findFirst: f.latest, create: f.create } }),
  adminActivityLog: { findMany: f.list }, user: { findUnique: f.assignee }, $queryRaw: f.summary,
} }));
import { readStoreApplicationFollowUp, readStoreApplicationFollowUpSummaries, saveStoreApplicationFollowUp, StoreApplicationFollowUpSchema } from "@/lib/admin/store-application-follow-up";

const actor = { id: "admin", role: "ADMIN" };
const previous = { id: "prior", createdAt: new Date(), metadata: { assignedToUserId: "other", contactStatus: "AWAITING_OWNER", channel: "EMAIL", _note: "Awaiting address confirmation" } };
beforeEach(() => {
  vi.resetAllMocks(); f.lock.mockResolvedValue([{ id: "store", ownerUserId: "owner", status: "PENDING" }]); f.latest.mockResolvedValue(null); f.create.mockResolvedValue({ id: "new" });
});
describe("store application assignment and contact audit trail", () => {
  it("claims a real store once and records actor and operational assignment only", async () => {
    expect(await saveStoreApplicationFollowUp("store", actor, { expectedEventId: null, action: "CLAIM" })).toEqual({ lastEventId: "new" });
    expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entityId: "store", actorUserId: "admin", metadata: expect.objectContaining({ assignedToUserId: "admin", contactStatus: "NOT_CONTACTED" }) }) }));
  });
  it("rejects missing stores, stale writes and a takeover by another admin", async () => {
    f.lock.mockResolvedValueOnce([]);
    await expect(saveStoreApplicationFollowUp("store", actor, { expectedEventId: null, action: "CLAIM" })).rejects.toMatchObject({ code: "STORE_MISSING" });
    f.latest.mockResolvedValue(previous);
    await expect(saveStoreApplicationFollowUp("store", actor, { expectedEventId: null, action: "CLAIM" })).rejects.toMatchObject({ code: "FOLLOW_UP_CHANGED" });
    await expect(saveStoreApplicationFollowUp("store", actor, { expectedEventId: "prior", action: "RELEASE" })).rejects.toMatchObject({ code: "FOLLOW_UP_ASSIGNED" });
    expect(f.create).not.toHaveBeenCalled();
  });
  it("preserves assignment when recording owner contact and allows an explicit super-admin release", async () => {
    f.latest.mockResolvedValue(previous);
    await saveStoreApplicationFollowUp("store", actor, { expectedEventId: "prior", action: "CONTACT", status: "READY_FOR_REVIEW", channel: "PHONE", note: "Owner confirmed collection hours" });
    expect(f.create.mock.calls[0][0].data.metadata).toEqual({ assignedToUserId: "other", contactStatus: "READY_FOR_REVIEW", channel: "PHONE", _note: "Owner confirmed collection hours" });
    await saveStoreApplicationFollowUp("store", { ...actor, role: "SUPER_ADMIN" }, { expectedEventId: "prior", action: "RELEASE" });
    expect(f.create.mock.calls[1][0].data.metadata.assignedToUserId).toBeNull();
  });
  it("validates follow-up dates and distinguishes keeping a reminder from clearing one", async () => {
    const task = { action: "REQUEST_CORRECTION", expectedEventId: "prior", item: "HOURS" } as const;
    expect(StoreApplicationFollowUpSchema.safeParse({
      onboardingFollowUp: { ...task, nextContactDate: "2026-02-30" },
    }).success).toBe(false);
    f.latest.mockResolvedValue({ ...previous, metadata: { ...previous.metadata, nextContactDate: "2026-12-24" } });
    await saveStoreApplicationFollowUp("store", actor, task);
    await saveStoreApplicationFollowUp("store", actor, { ...task, nextContactDate: null });
    expect(f.create.mock.calls[0][0].data.metadata.nextContactDate).toBe("2026-12-24");
    expect(f.create.mock.calls[1][0].data.metadata).not.toHaveProperty("nextContactDate");
  });
  it("retains old requests, rejects duplicate sections and prevents undeliverable corrections", async () => {
    const action = "REQUEST_CORRECTION" as const;
    for (const items of [[], ["CONTACT", "CONTACT"], ["INTERNAL"]]) {
      expect(StoreApplicationFollowUpSchema.safeParse({ onboardingFollowUp: { action, items, expectedEventId: null } }).success).toBe(false);
    }
    f.latest.mockResolvedValue({ ...previous, metadata: { ...previous.metadata, requestedItem: "PICKUP", submittedAt: "2026-12-26T06:00:00Z" } });
    const command = { action, expectedEventId: "prior", item: "CONTACT" } as const;
    await saveStoreApplicationFollowUp("store", actor, command);
    const metadata = f.create.mock.calls[0][0].data.metadata;
    expect(metadata.requestedItems).toEqual(["PICKUP", "CONTACT"]);
    expect(metadata).not.toHaveProperty("submittedAt");
    f.lock.mockResolvedValueOnce([{ id: "store", ownerUserId: null, status: "PENDING" }]);
    await expect(saveStoreApplicationFollowUp("store", actor, command)).rejects.toMatchObject({ code: "OWNER_REQUIRED" });
  });
  it("rejects mixed profile/approval changes and invalid or blank contact evidence", () => {
    expect(StoreApplicationFollowUpSchema.safeParse({ onboardingFollowUp: { expectedEventId: null, action: "CLAIM" }, status: "ACTIVE" }).success).toBe(false);
    expect(StoreApplicationFollowUpSchema.safeParse({ onboardingFollowUp: { expectedEventId: null, action: "CONTACT", status: "READY_FOR_REVIEW", channel: "PHONE", note: "   " } }).success).toBe(false);
  });
  it("returns a bounded history and safe queue summary without notes", async () => {
    f.list.mockResolvedValue([{ ...previous, message: "Owner contact recorded", actorUser: { name: "Reviewer" } }]); f.assignee.mockResolvedValue({ name: "Assigned reviewer", status: "ACTIVE" });
    expect(await readStoreApplicationFollowUp("store")).toMatchObject({ assignedToName: "Assigned reviewer", contactStatus: "AWAITING_OWNER", history: [{ actorName: "Reviewer", note: "Awaiting address confirmation" }] });
    expect(f.list.mock.calls[0][0].take).toBe(20);
    f.summary.mockResolvedValue([{ entityId: "store", metadata: previous.metadata }]);
    expect((await readStoreApplicationFollowUpSummaries(["store"])).get("store")).toEqual({ assigned: true, contactStatus: "AWAITING_OWNER" });
  });
});
