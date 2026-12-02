import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ regions: vi.fn(), province: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { deliveryRegion: { findMany: mocks.regions } } }));
vi.mock("@/lib/maps/geocode.service", () => ({ reverseGeocodeSouthAfricanProvince: mocks.province }));
import { checkDeliveryZone } from "@/lib/maps/delivery-zone.service";

const province = { id: "gauteng-wide", name: "Gauteng province-wide", province: "Gauteng", coverageMode: "PROVINCE", centerLat: null, centerLng: null, coverageRadiusKm: null, maxDistanceKm: null };
beforeEach(() => { vi.resetAllMocks(); mocks.regions.mockResolvedValue([province]); mocks.province.mockResolvedValue("Gauteng"); });

describe("province-wide operational coverage", () => {
  it.each([[-25.7479, 28.2293], [-26.2041, 28.0473], [-26.67, 27.93]])("accepts a verified Gauteng location independently of a city radius", async (lat, lng) => {
    expect(await checkDeliveryZone(lat, lng)).toMatchObject({ matched: true, regionId: "gauteng-wide", withinMaxDistance: true, calculationType: "provider_verified_province" });
    expect(mocks.province).toHaveBeenCalledWith(lat, lng);
    expect(mocks.regions).toHaveBeenCalledWith(expect.objectContaining({ where: { active: true, pricingEnabled: true } }));
  });
  it.each(["North West", "Western Cape", null])("rejects other provinces and unresolved provider geography", async verified => {
    mocks.province.mockResolvedValue(verified);
    expect((await checkDeliveryZone(-26, 28)).matched).toBe(false);
  });
  it("does not turn legacy regions with missing radius data into province-wide coverage", async () => {
    mocks.regions.mockResolvedValue([{ ...province, coverageMode: "RADIUS" }]);
    expect((await checkDeliveryZone(-26, 28)).matched).toBe(false);
    expect(mocks.province).not.toHaveBeenCalled();
  });
  it("keeps valid radius behavior and avoids an unnecessary provider request", async () => {
    mocks.regions.mockResolvedValue([{ ...province, id: "radius", coverageMode: "RADIUS", centerLat: -26, centerLng: 28, coverageRadiusKm: 10, maxDistanceKm: 20 }, province]);
    expect((await checkDeliveryZone(-26, 28)).regionId).toBe("radius");
    expect(mocks.province).not.toHaveBeenCalled();
  });
  it("does not mistake an address-to-region-centre distance for the configured road-route limit", async () => {
    // ~22 km from the regional centre, inside a 50 km radius; the 10 km
    // maximum is enforced later against the pickup-to-dropoff road route.
    mocks.regions.mockResolvedValue([{ ...province, id: "radius-road-cap", coverageMode: "RADIUS", centerLat: -26, centerLng: 28, coverageRadiusKm: 50, maxDistanceKm: 10 }]);
    expect(await checkDeliveryZone(-25.8, 28)).toMatchObject({
      matched: true, regionId: "radius-road-cap", withinMaxDistance: true,
    });
    expect(mocks.province).not.toHaveBeenCalled();
  });
  it("still excludes addresses outside a region's geometric operating radius", async () => {
    mocks.regions.mockResolvedValue([{ ...province, id: "radius-road-cap", coverageMode: "RADIUS", centerLat: -26, centerLng: 28, coverageRadiusKm: 5, maxDistanceKm: 50 }]);
    expect((await checkDeliveryZone(-25.8, 28)).matched).toBe(false);
  });
  it("resolves overlapping RADIUS regions deterministically by displayOrder then nearest center", async () => {
    mocks.regions.mockResolvedValue([
      { ...province, id: "braam", name: "Braamfontein", displayOrder: 0, coverageMode: "RADIUS", centerLat: -26.1929, centerLng: 28.0305, coverageRadiusKm: 15, maxDistanceKm: 80 },
      { ...province, id: "jhb", name: "Johannesburg Metro", displayOrder: 0, coverageMode: "RADIUS", centerLat: -26.2041, centerLng: 28.0473, coverageRadiusKm: 35, maxDistanceKm: 120 },
    ]);
    expect((await checkDeliveryZone(-26.2041, 28.0473)).regionId).toBe("jhb");
    mocks.regions.mockResolvedValue([
      { ...province, id: "braam", name: "Braamfontein", displayOrder: 12, coverageMode: "RADIUS", centerLat: -26.1929, centerLng: 28.0305, coverageRadiusKm: 15, maxDistanceKm: 80 },
      { ...province, id: "jhb", name: "Johannesburg Metro", displayOrder: 1, coverageMode: "RADIUS", centerLat: -26.2041, centerLng: 28.0473, coverageRadiusKm: 35, maxDistanceKm: 120 },
    ]);
    expect((await checkDeliveryZone(-26.1929, 28.0342)).regionId).toBe("jhb");
  });
});
