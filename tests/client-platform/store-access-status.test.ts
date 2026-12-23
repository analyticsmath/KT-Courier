import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  store: { findMany: vi.fn() },
  storeEmployeeMembership: { findMany: vi.fn() },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
import { storeAccess } from "@/lib/client-platform/store-access";
beforeEach(() => {
  vi.resetAllMocks();
  db.user.findUnique.mockResolvedValue({ status: "ACTIVE", role: "STORE" });
});
describe("owned store status restrictions", () => {
  it.each(["SUSPENDED", "DISABLED"])("rejects deliveries for a %s store", async status => {
    db.store.findMany.mockResolvedValue([{ id: "store-one", status }]);
    await expect(storeAccess("owner-one", "deliveries")).rejects.toMatchObject({ code: "STORE_SUSPENDED", status: 403 });
    expect(db.storeEmployeeMembership.findMany).not.toHaveBeenCalled();
  });
  it("permits active owned stores", async () => {
    db.store.findMany.mockResolvedValue([{ id: "store-one", status: "ACTIVE" }]);
    await expect(storeAccess("owner-one", "deliveries")).resolves.toMatchObject({ store: { id: "store-one" }, owner: true });
  });
  it("retains access for pending onboarding", async () => {
    db.store.findMany.mockResolvedValue([{ id: "store-one", status: "PENDING" }]);
    await expect(storeAccess("owner-one", "settings")).resolves.toMatchObject({ store: { id: "store-one" }, owner: true });
  });
  it("requires an explicit choice for employees with multiple active memberships", async () => {
    db.store.findMany.mockResolvedValue([]);
    db.storeEmployeeMembership.findMany.mockResolvedValue([
      { storeId: "store-one", store: { id: "store-one", status: "ACTIVE" }, permissions: ["orders"] },
      { storeId: "store-two", store: { id: "store-two", status: "ACTIVE" }, permissions: ["orders"] },
    ]);
    await expect(storeAccess("employee", "orders")).rejects.toMatchObject({ code: "STORE_CONTEXT_AMBIGUOUS", status: 409 });
    await expect(storeAccess("employee", "orders", "store-two")).resolves.toMatchObject({ store: { id: "store-two" }, owner: false });
  });
  it("limits explicit pickup settings access to the selected authorized store", async () => {
    db.store.findMany.mockResolvedValue([]);
    db.storeEmployeeMembership.findMany.mockResolvedValue([
      { storeId: "store-one", store: { id: "store-one", status: "ACTIVE" }, permissions: ["settings"] },
      { storeId: "store-two", store: { id: "store-two", status: "ACTIVE" }, permissions: ["deliveries"] },
    ]);
    await expect(storeAccess("employee", "settings", "store-one")).resolves.toMatchObject({ store: { id: "store-one" }, owner: false });
    await expect(storeAccess("employee", "settings", "store-two")).rejects.toMatchObject({ code: "STORE_ACCESS_DENIED" });
    await expect(storeAccess("employee", "settings", "store-three")).rejects.toMatchObject({ code: "STORE_ACCESS_DENIED" });
  });
});
