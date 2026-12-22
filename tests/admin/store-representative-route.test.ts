import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ region: vi.fn(), zone: vi.fn(), route: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { deliveryRegion: { findUnique: mocks.region } } }));
vi.mock("@/lib/maps/routes.service", () => ({ calculateRoute: mocks.route }));
vi.mock("@/lib/maps/delivery-zone.service", () => ({ checkDeliveryZone: mocks.zone }));
import { checkStoreRepresentativeRoute } from "@/lib/admin/store-representative-route";
const origin = { latitude: -26.2, longitude: 28.04 };
const route = { ok: true, route: { distanceMeters: 4500, durationSeconds: 500, routeSummary: "fixture", provider: "e2e_deterministic" } };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.region.mockResolvedValue({ centerLat: -26.15, centerLng: 28.06, active: true, pricingEnabled: true, maxDistanceKm: 20 });
  mocks.zone.mockResolvedValue({ matched: true, regionId: "region", withinMaxDistance: true });
  mocks.route.mockResolvedValue(route);
});
describe("fresh representative store road-route decision", () => {
  it("uses current same-region destination and provider route, not a certificate", async () => {
    expect(await checkStoreRepresentativeRoute("region", origin)).toMatchObject({ verified: true, distanceMeters: 4500, durationSeconds: 500, checkedAt: expect.any(String) });
    expect(mocks.zone).toHaveBeenCalledWith(-26.15,28.06);
    expect(mocks.route).toHaveBeenCalledWith(-26.2,28.04,-26.15,28.06);
  });
  it("rejects a wrong-region representative point before calculation", async () => {
    mocks.zone.mockResolvedValueOnce({ matched: true, regionId: "other", withinMaxDistance: true });
    expect((await checkStoreRepresentativeRoute("region", origin)).verified).toBe(false);
    expect(mocks.route).not.toHaveBeenCalled();
  });
  it("fails closed for region deactivation, approximate, over-limit, or timed-out route", async () => {
    mocks.region.mockResolvedValueOnce({ active: false, pricingEnabled: true });
    expect((await checkStoreRepresentativeRoute("region", origin)).verified).toBe(false);
    mocks.route.mockResolvedValueOnce({ ...route, route: { ...route.route, isApproximate: true } });
    expect((await checkStoreRepresentativeRoute("region", origin)).verified).toBe(false);
    mocks.route.mockResolvedValueOnce({ ...route, route: { ...route.route, distanceMeters: 21000 } });
    expect((await checkStoreRepresentativeRoute("region", origin)).verified).toBe(false);
    mocks.route.mockRejectedValueOnce(new Error("provider timeout"));
    expect((await checkStoreRepresentativeRoute("region", origin)).verified).toBe(false);
  });
});
