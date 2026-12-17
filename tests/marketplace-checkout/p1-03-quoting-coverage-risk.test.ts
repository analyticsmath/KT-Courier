import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { CommercialSurchargeCalculationType, Prisma, SystemSettingType } from "@prisma/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DeliveryConfiguration } from "@/lib/client-platform/contracts";
import { haversineKm } from "@/lib/maps/delivery-zone.service";
import { regionBoundaryIssues, regionRouteLimitKm } from "@/lib/maps/region-boundaries";
import { calculateMarketplaceCourierTariff } from "@/lib/marketplace-checkout/courier-tariff-calculation";
import { INITIAL_HIGH_RISK_AREAS } from "@/lib/settings/high-risk-area-policy";
import { validateSettingValue } from "@/lib/validation/admin-settings";

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

const tariff = { baseFee: "89.00", perKmRate: "0.00", maximumWeightKg: null, minimumCharge: null };
const service: DeliveryConfiguration & { id: string; version: number } = {
  id: "economy-v2",
  version: 2,
  stableKey: "CLIENT_ECONOMY",
  displayName: "Economy",
  active: true,
  turnaround: "3–4 business days",
  provinces: ["Gauteng"],
  regionIds: [],
  tariffs: {
    SMALL: tariff,
    MEDIUM: { ...tariff, baseFee: "129.00" },
    LARGE: { ...tariff, baseFee: "179.00" },
  },
  expectedVersion: 1,
  reason: "Documented active tariff",
};

describe("P1-03 parcel/marketplace surcharge parity, Jhb/Pta seed coverage, and high-risk editor", () => {
  it("applies active commercial surcharges and VAT consistently in marketplace courier tariff calculation", () => {
    const result = calculateMarketplaceCourierTariff({
      service,
      parcel: {
        status: "CLASSIFIED",
        sizeClass: "SMALL",
        weightKg: 3,
        reason: "REVIEWED_SINGLE_PREPACKAGED_UNIT",
        packageVersion: 2,
        profileId: "small",
        profileVersion: 2,
      },
      distanceMeters: 25_000,
      durationSeconds: 1800,
      regionContext: { origin: null, destination: null },
      tax: { enabled: true, rate: new Prisma.Decimal("0.15"), source: "configured" },
      configuredSurcharges: [
        {
          id: "sur_fuel_1",
          stableKey: "FUEL_SURCHARGE",
          versionNumber: 1,
          calculationType: CommercialSurchargeCalculationType.FIXED,
          value: new Prisma.Decimal("15.00"),
          reason: "Temporary fuel levy",
          customerMessage: "Fuel surcharge",
          priority: 1,
        },
      ],
    } as never);

    expect(result.calculation.subtotal.toFixed(2)).toBe("104.00");
    expect(result.calculation.taxAmount.toFixed(2)).toBe("15.60");
    expect(result.calculation.total.toFixed(2)).toBe("119.60");

    const matrixQuoteSource = readRepoFile("lib/marketplace-checkout/matrix-quote.service.ts");
    expect(matrixQuoteSource).toContain("activeCommercialSurcharges");
    expect(matrixQuoteSource).toContain("configuredSurcharges");
  });

  it("seeds bounded Jhb/Pta and major metro delivery regions with zero boundary issues", async () => {
    const seededRegionsMod = await import("@/lib/maps/seeded-regions");
    expect(Array.isArray(seededRegionsMod.SEEDED_DELIVERY_REGIONS)).toBe(true);
    expect(seededRegionsMod.SEEDED_DELIVERY_REGIONS.length).toBeGreaterThanOrEqual(8);

    for (const region of seededRegionsMod.SEEDED_DELIVERY_REGIONS) {
      expect(regionBoundaryIssues(region)).toEqual([]);
      expect(region.pricingEnabled).toBe(true);
    }

    const jhb = seededRegionsMod.SEEDED_DELIVERY_REGIONS.find((r) => r.slug === "johannesburg-metro");
    const pta = seededRegionsMod.SEEDED_DELIVERY_REGIONS.find((r) => r.slug === "pretoria-metro");
    expect(jhb).toBeDefined();
    expect(pta).toBeDefined();

    // Sandton to Pretoria CBD (~51 km) must be covered by seeded regions & route limit
    const sandtonLat = -26.1076;
    const sandtonLng = 28.0567;
    const ptaLat = -25.7479;
    const ptaLng = 28.2293;
    expect(haversineKm(Number(jhb!.centerLat), Number(jhb!.centerLng), sandtonLat, sandtonLng)).toBeLessThanOrEqual(
      Number(jhb!.coverageRadiusKm),
    );
    expect(haversineKm(Number(pta!.centerLat), Number(pta!.centerLng), ptaLat, ptaLng)).toBeLessThanOrEqual(
      Number(pta!.coverageRadiusKm),
    );
    expect(regionRouteLimitKm(pta!)!).toBeGreaterThanOrEqual(75);
    // Primary Jhb and Pta metros have displayOrder 1 and separated core radii so Pretoria never resolves to Johannesburg Metro
    expect(jhb!.displayOrder).toBe(1);
    expect(pta!.displayOrder).toBe(1);
    expect(haversineKm(Number(jhb!.centerLat), Number(jhb!.centerLng), ptaLat, ptaLng)).toBeGreaterThan(
      Number(jhb!.coverageRadiusKm),
    );
    const subZones = seededRegionsMod.SEEDED_DELIVERY_REGIONS.filter(
      (r) => !["johannesburg-metro", "pretoria-metro", "cape-town-metro", "durban-metro"].includes(r.slug),
    );
    expect(subZones.every((r) => r.displayOrder >= 10)).toBe(true);

    const seedSource = readRepoFile("prisma/seed.ts");
    expect(seedSource).toContain("SEEDED_DELIVERY_REGIONS");
    expect(seedSource).toContain("displayOrder");
    expect(seedSource).toContain("coverageRadiusKm");
    expect(seedSource).toContain("pricingEnabled");
  });

  it("provides a structured high-risk locality editor in Admin Settings validated against high-risk policy", async () => {
    const editorPath = "components/admin/HighRiskAreasEditor.tsx";
    expect(existsSync(path.resolve(process.cwd(), editorPath))).toBe(true);

    const settingsSource = readRepoFile("components/admin/SettingsManager.tsx");
    expect(settingsSource).toContain("HighRiskAreasEditor");
    expect(settingsSource).toContain("delivery.high_risk_areas");

    const { SettingsManager } = await import("@/components/admin/SettingsManager");
    const html = renderToStaticMarkup(
      createElement(SettingsManager, {
        canChangeVat: true,
        settings: [
          {
            id: "set_high_risk",
            key: "delivery.high_risk_areas",
            label: "High-risk delivery areas",
            description: "Named cash-restricted localities across Johannesburg and Pretoria.",
            type: SystemSettingType.JSON,
            value: [...INITIAL_HIGH_RISK_AREAS],
            updatedAt: new Date("2026-11-30T10:00:00Z"),
            sensitivity: "INTERNAL",
            mutability: "MUTABLE",
            restartRequired: false,
            readinessImpact: null,
          },
        ],
      }),
    );
    expect(html).toContain("Add locality");
    expect(html).toContain(INITIAL_HIGH_RISK_AREAS[0].name);
    expect(html).not.toContain("<textarea");

    const validResult = validateSettingValue(
      SystemSettingType.JSON,
      [...INITIAL_HIGH_RISK_AREAS],
      "delivery.high_risk_areas",
    );
    expect(validResult.ok).toBe(true);
  });
});
