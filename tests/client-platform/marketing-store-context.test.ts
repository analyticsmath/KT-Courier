import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStoreForUser, resolveStoreActorContext } from "@/lib/auth/store-context";

const context = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-platform/store-access", () => ({ requestStoreContextId: context }));
const owned = { id: "owned", ownerUserId: "user", status: "ACTIVE" };
const staff = { store: { id: "staff", ownerUserId: "other", status: "ACTIVE" }, permissions: ["marketing.advertising"] };
const user = { id: "user", role: "STORE", status: "ACTIVE" } as const;
function database(owners: typeof owned[], memberships: typeof staff[]) {
  return { store: { findMany: vi.fn().mockResolvedValue(owners) },
    storeEmployeeMembership: { findMany: vi.fn().mockResolvedValue(memberships) } };
}

describe("seller advertising workspace", () => {
  beforeEach(() => { context.mockResolvedValue(null); });
  it("does not choose between an owned and a staffed business without a selection", async () => {
    for (const owners of [[owned], [owned, { ...owned, id: "another" }]]) {
      const db = database(owners, [staff]);
      expect(await getStoreForUser("user", db as never, "marketing.advertising")).toBeNull();
      expect(await resolveStoreActorContext(user as never, db as never)).toBeNull();
    }
  });
  it("permits a single pending owner, but excludes a disabled workspace", async () => {
    const pending = { ...owned, status: "PENDING" };
    expect(await getStoreForUser("user", database([pending], []) as never)).toEqual(pending);
    expect(await getStoreForUser("user", database([{ ...owned, status: "DISABLED" }], []) as never)).toBeNull();
  });
  it("keeps independent workspace selections and distinguishes advertising from funding", async () => {
    context.mockResolvedValueOnce("owned").mockResolvedValue("staff");
    const ownerDb = database([owned], []);
    expect(await getStoreForUser("user", ownerDb as never)).toEqual(owned);
    expect(ownerDb.store.findMany.mock.calls[0][0].where).toEqual({ ownerUserId: "user", id: "owned" });
    const db = database([], [staff]);
    expect(await getStoreForUser("user", db as never, "marketing.advertising")).toEqual(staff.store);
    expect(await getStoreForUser("user", db as never, "marketing.funding")).toBeNull();
    expect(await resolveStoreActorContext(user as never, db as never)).toMatchObject({
      relationship: "EMPLOYEE", storeId: "staff", permissions: staff.permissions,
    });
    expect(db.storeEmployeeMembership.findMany.mock.calls[0][0].where).toMatchObject({
      userId: "user", storeId: "staff", status: "ACTIVE", store: { status: "ACTIVE" },
    });
    db.storeEmployeeMembership.findMany.mockResolvedValue([]);
    expect(await getStoreForUser("user", db as never, "marketing.advertising")).toBeNull();
  });
});
