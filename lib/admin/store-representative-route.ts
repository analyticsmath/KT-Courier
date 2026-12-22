import { prisma } from "@/lib/db/prisma";
import { calculateRoute } from "@/lib/maps/routes.service";
import { checkDeliveryZone } from "@/lib/maps/delivery-zone.service";
import type { RouteCalculationResult, DeliveryZoneCheckResult } from "@/lib/maps/google-maps.types";
import { hasValidStorePickupMapMarker } from "@/lib/marketplace-checkout/store-pickup-selection";

type Coordinates = { latitude: number; longitude: number };
export type StoreRepresentativeRouteCalculator = (pickupLat: number, pickupLng: number, dropoffLat: number, dropoffLng: number) => Promise<RouteCalculationResult>;
const unverified = { verified: false, provider: null, distanceMeters: null, durationSeconds: null } as const;

/** Bounded non-mutating provider route probe. No certificate or prior successful
 * quote can replace this fresh check. A point inside the configured service
 * region is a representative probe only, not a buyer delivery guarantee.
 */
export async function checkStoreRepresentativeRoute(
  regionId: string,
  origin: Coordinates,
  routeCalculator: StoreRepresentativeRouteCalculator = calculateRoute,
  zoneChecker: (lat: number, lng: number) => Promise<DeliveryZoneCheckResult> = checkDeliveryZone,
) {
  const checkedAt = new Date().toISOString();
  try {
    const region = prisma.deliveryRegion?.findUnique
      ? await prisma.deliveryRegion.findUnique({ where: { id: regionId }, select: { centerLat: true, centerLng: true, maxDistanceKm: true, active: true, pricingEnabled: true } })
      : null;
    if (region && (!region.active || !region.pricingEnabled)) return { ...unverified, checkedAt };
    // A region center is preferred; for a province-wide region without an
    // explicit center, probe a nearby point rather than the same coordinates.
    let destination = { latitude: origin.latitude + 0.005, longitude: origin.longitude + 0.005 };
    if (region?.centerLat != null && region.centerLng != null) {
      const center = { latitude: Number(region.centerLat), longitude: Number(region.centerLng) };
      if (hasValidStorePickupMapMarker(center) &&
          (Math.abs(center.latitude - origin.latitude) >= 0.0001 || Math.abs(center.longitude - origin.longitude) >= 0.0001)) destination = center;
    }
    if (!hasValidStorePickupMapMarker(origin) || !hasValidStorePickupMapMarker(destination)) return { ...unverified, checkedAt };
    const destinationCoverage = await zoneChecker(destination.latitude, destination.longitude);
    if (!destinationCoverage.matched || destinationCoverage.regionId !== regionId || destinationCoverage.withinMaxDistance !== true) return { ...unverified, checkedAt };
    const maxMeters = region?.maxDistanceKm == null ? null : Number(region.maxDistanceKm) * 1000;
    if (maxMeters !== null && (!Number.isFinite(maxMeters) || maxMeters <= 0)) return { ...unverified, checkedAt };
    const result = await routeCalculator(origin.latitude, origin.longitude, destination.latitude, destination.longitude);
    if (!result.ok || result.route.isApproximate || !Number.isFinite(result.route.distanceMeters) || result.route.distanceMeters <= 0 ||
        !Number.isFinite(result.route.durationSeconds) || result.route.durationSeconds <= 0 ||
        (maxMeters !== null && result.route.distanceMeters > maxMeters)) return { ...unverified, checkedAt };
    return { verified: true, provider: result.route.provider, distanceMeters: result.route.distanceMeters, durationSeconds: result.route.durationSeconds, checkedAt };
  } catch {
    return { ...unverified, checkedAt };
  }
}
