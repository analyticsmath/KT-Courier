import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";

const f = vi.hoisted(() => ({ store: { update: vi.fn(), findUniqueOrThrow: vi.fn() }, lock: vi.fn(), rebuild: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: (work: (tx: unknown) => unknown) => work({ store: f.store, $queryRaw: f.lock }) } }));
vi.mock("@/lib/services/storefront-store.service", () => ({ rebuildStorefrontStoreDocument: f.rebuild }));
import { adminUpdateStore } from "@/lib/services/admin-stores.service";

beforeEach(() => { vi.resetAllMocks(); f.store.findUniqueOrThrow.mockResolvedValue({ id: "store-1", operatingHours: null }); });
describe("administrator trading hours persistence", () => {
  it("writes the validated schedule and invalidates prior checkout evidence without modifying financial state", async () => {
    const result = { id: "store-1", operatingHours: DEFAULT_STORE_OPERATING_HOURS };
    f.store.update.mockResolvedValueOnce(result);
    expect(await adminUpdateStore("store-1", { operatingHours: DEFAULT_STORE_OPERATING_HOURS })).toEqual(result);
    expect(f.store.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "store-1" }, data: { operatingHours: DEFAULT_STORE_OPERATING_HOURS, commerceReadinessRevision: { increment: 1 } },
    });
    expect(f.rebuild).toHaveBeenCalledOnce();
  });
  it("keeps reviewed evidence current on an identical save, but invalidates it if contact changes", async () => {
    f.store.findUniqueOrThrow.mockResolvedValue({ id: "store-1", contactName: "Owner", operatingHours: DEFAULT_STORE_OPERATING_HOURS });
    await adminUpdateStore("store-1", { operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Owner" });
    expect(f.store.update).not.toHaveBeenCalled();
    expect(f.rebuild).not.toHaveBeenCalled();
    await adminUpdateStore("store-1", { contactName: "New owner contact" });
    expect(f.store.update.mock.calls[0][0].data).toHaveProperty("commerceReadinessRevision", { increment: 1 });
    expect(f.rebuild).toHaveBeenCalledOnce();
  });
});
