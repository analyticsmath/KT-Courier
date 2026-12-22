import { describe, expect, it, vi } from "vitest";
import { assertStoreTerritoryAllows, isStoreAvailable } from "@/lib/services/serviceability.service";
import { StoreTerritoryInput } from "@/lib/services/store-selling-territory.service";
describe("seller territory", () => {
  it("keeps default national visibility separate from actual destination permission", async () => {
    const db = { storeSellingTerritory: { findUnique: vi.fn().mockResolvedValue(null) } };
    // The repository is deliberately minimal; no route or payment is simulated.
    await expect(assertStoreTerritoryAllows(db as never, "s1", "Gauteng", "pretoria")).resolves.toBeNull();
    db.storeSellingTerritory.findUnique.mockResolvedValue({ scope: "PROVINCES", provinces: ["Gauteng"], zoneIds: [], updatedAt: new Date("2026-10-01") });
    await expect(assertStoreTerritoryAllows(db as never, "s1", "Gauteng", "pretoria")).resolves.toBe("2026-10-01T00:00:00.000Z");
    await expect(assertStoreTerritoryAllows(db as never, "s1", "Western Cape", "cape-town")).rejects.toMatchObject({ reason: "STORE_TERRITORY_RESTRICTED" });
    expect(isStoreAvailable({ scope: "ZONES", provinces: [], zoneIds: ["pretoria"], province: "Gauteng", regionId: "pretoria" })).toBe(true);
    expect(isStoreAvailable({ scope: "ZONES", provinces: [], zoneIds: ["pretoria"], province: "Gauteng", regionId: null })).toBe(false);
  });
  it("requires explicit, valid, unambiguous restriction values and an optimistic revision", () => {
    const base = { scope: "PROVINCES", provinces: ["Gauteng"], zoneIds: [], expectedUpdatedAt: null };
    expect(StoreTerritoryInput.safeParse(base).success).toBe(true);
    for (const change of [{ provinces: [] }, { provinces: ["Gauteng", "Gauteng"] }, { provinces: ["GP"] }, { scope: "NATIONWIDE" }, { zoneIds: ["pretoria"] }, { expectedUpdatedAt: undefined }]) {
      expect(StoreTerritoryInput.safeParse({ ...base, ...change }).success).toBe(false);
    }
  });
});
