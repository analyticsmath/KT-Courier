import { describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ access: vi.fn(), territory: vi.fn(), regions: vi.fn() }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: m.access }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { storeSellingTerritory: { findUnique: m.territory }, deliveryRegion: { findMany: m.regions } } }));
import { readStoreTerritory, updateStoreTerritory } from "@/lib/services/store-selling-territory.service";

describe("explicit selling territory workspace", () => {
  it("queries the authorized selected business rather than the first owned store", async () => {
    m.access.mockResolvedValue({ owner: true, store: { id: "chosen" } });
    m.territory.mockResolvedValue(null); m.regions.mockResolvedValue([]);
    await readStoreTerritory("owner", "chosen");
    expect(m.access).toHaveBeenCalledWith("owner", "settings", "chosen");
    expect(m.territory).toHaveBeenCalledWith({ where: { storeId: "chosen" } });
  });
  it("denies a selected business when current access does not authorize it", async () => {
    m.access.mockRejectedValueOnce(new Error("denied"));
    await expect(updateStoreTerritory("owner", { scope: "NATIONWIDE", provinces: [], zoneIds: [], expectedUpdatedAt: null }, "foreign")).rejects.toThrow("denied");
    expect(m.access).toHaveBeenLastCalledWith("owner", "settings", "foreign");
  });
});
