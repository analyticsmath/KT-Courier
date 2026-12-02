// Server-only. Do NOT import into Client Components.
// Checks whether coordinates fall within configured delivery regions.

import { prisma } from "@/lib/db/prisma";
import type { DeliveryZoneCheckResult } from "./google-maps.types";
import { regionBoundaryIssues } from "./region-boundaries";
import { reverseGeocodeSouthAfricanProvince } from "./geocode.service";

// ─── Haversine distance (km) between two lat/lng points ──────────────────────

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRad(deg: number) {
  return (deg * Math.PI) / 180;
}

// ─── Check whether a dropoff coordinate is within any active region ───────────

export async function checkDeliveryZone(
  dropoffLat: number,
  dropoffLng: number
): Promise<DeliveryZoneCheckResult> {
  let regions;
  try {
    regions = await prisma.deliveryRegion.findMany({
      where: { active: true, pricingEnabled: true },
      select: {
        id: true,
        name: true,
        province: true,
        displayOrder: true,
        coverageMode: true,
        centerLat: true,
        centerLng: true,
        coverageRadiusKm: true,
        maxDistanceKm: true,
      },
      orderBy: [{ displayOrder: "asc" }, { id: "asc" }],
    });
  } catch {
    // Unknown coverage is not serviceability; quote callers must reject it.
    return {
      matched: false,
      regionId: null,
      regionName: null,
      withinMaxDistance: null,
      warningMessage: "Service area check unavailable. Please contact us to confirm coverage.",
      calculationType: "geometric_haversine",
    };
  }

  if (regions.length === 0) {
    return {
      matched: false,
      regionId: null,
      regionName: null,
      withinMaxDistance: null,
      warningMessage: null,
      calculationType: "geometric_haversine",
    };
  }

  const matchingRadiusCandidates: Array<{
    id: string;
    name: string;
    displayOrder: number;
    distKm: number;
  }> = [];

  for (const region of regions) {
    if (regionBoundaryIssues(region).length) continue;
    if (region.coverageMode === "PROVINCE") continue;

    const centerLat = Number(region.centerLat);
    const centerLng = Number(region.centerLng);

    if (!region.coverageRadiusKm) continue;

    const distKm = haversineKm(dropoffLat, dropoffLng, centerLat, centerLng);
    const radiusKm = Number(region.coverageRadiusKm);

    if (distKm <= radiusKm) {
      const rawOrder = (region as { displayOrder?: unknown }).displayOrder;
      matchingRadiusCandidates.push({
        id: region.id,
        name: region.name,
        displayOrder: typeof rawOrder === "number" && Number.isFinite(rawOrder) ? rawOrder : 0,
        distKm,
      });
    }
  }

  if (matchingRadiusCandidates.length > 0) {
    matchingRadiusCandidates.sort((a, b) => {
      if (a.displayOrder !== b.displayOrder) {
        return a.displayOrder - b.displayOrder;
      }
      if (a.distKm !== b.distKm) {
        return a.distKm - b.distKm;
      }
      return a.id.localeCompare(b.id);
    });
    const best = matchingRadiusCandidates[0]!;
    // Radius defines the geographic pickup/dropoff boundary. maxDistanceKm
    // limits the VERIFIED pickup-to-dropoff ROAD route, not the distance
    // between this single address and the region centre. Both quote paths
    // independently enforce regionRouteLimitKm after provider routing.
    return {
      matched: true,
      regionId: best.id,
      regionName: best.name,
      withinMaxDistance: true,
      warningMessage: null,
      calculationType: "geometric_haversine",
    };
  }

  const provinceRegions = regions.filter(region => region.coverageMode === "PROVINCE" && regionBoundaryIssues(region).length === 0);
  if (provinceRegions.length) {
    const verifiedProvince = await reverseGeocodeSouthAfricanProvince(dropoffLat, dropoffLng);
    const region = verifiedProvince ? provinceRegions.find(region => region.province === verifiedProvince) : null;
    if (region) return {
      matched: true,
      regionId: region.id,
      regionName: region.name,
      withinMaxDistance: true, // Optional road-distance limits are checked against the verified route.
      warningMessage: null,
      calculationType: "provider_verified_province",
    };
  }
  return {
    matched: false,
    regionId: null,
    regionName: null,
    withinMaxDistance: null,
    warningMessage:
      "This address may be outside our current service area. Please contact us to confirm coverage.",
    calculationType: "geometric_haversine",
  };
}

// ─── Match order to a delivery region by dropoff city/province (fallback) ─────

export async function matchRegionByCity(
  city: string | null,
  province: string | null
): Promise<{ regionId: string | null; regionName: string | null }> {
  if (!city && !province) return { regionId: null, regionName: null };

  try {
    const regions = await prisma.deliveryRegion.findMany({
      where: {
        active: true,
        OR: [
          city ? { city: { equals: city, mode: "insensitive" } } : undefined,
          province ? { province: { equals: province, mode: "insensitive" } } : undefined,
        ].filter(Boolean) as { city?: { equals: string; mode: "insensitive" }; province?: { equals: string; mode: "insensitive" } }[],
      },
      select: { id: true, name: true },
      orderBy: { displayOrder: "asc" },
      take: 1,
    });

    if (regions[0]) {
      return { regionId: regions[0].id, regionName: regions[0].name };
    }
  } catch {
    // non-blocking
  }

  return { regionId: null, regionName: null };
}
