import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { calculateMarketplaceMatrixFee, marketplaceMatrixHighRisk } from "@/lib/marketplace-checkout/matrix-fee-calculation";
import type { ModulePriceSnapshot } from "@/lib/commercial/module-price-policy";
const d = (value: string) => new Prisma.Decimal(value);
const input = { originRegionId: "origin", destinationRegionId: "destination", highRiskRegionIds: [], matchedAreaIds: [] };
const modulePricing: ModulePriceSnapshot = {
  moduleId: "module", moduleCode: "SPECIAL", updatedAt: "2026-12-23T00:00:00.000Z", policy: {
    additionalPerKmZar: "1.00", minimumDeliveryFeeZar: "110.00", maximumDeliveryFeeZar: "150.00", message: "Approved additional module handling",
  },
};
describe("marketplace matrix risk and charge parity", () => {
  it("uses confirmed risk identities independently of monetary surcharges", () => {
    expect(marketplaceMatrixHighRisk(input)).toBe(false);
    expect(marketplaceMatrixHighRisk({ ...input, highRiskRegionIds: ["origin"] })).toBe(true);
    expect(marketplaceMatrixHighRisk({ ...input, highRiskRegionIds: ["destination"] })).toBe(true);
    expect(marketplaceMatrixHighRisk({ ...input, matchedAreaIds: ["area-test"] })).toBe(true);
    expect(marketplaceMatrixHighRisk({ ...input, highRiskRegionIds: ["unrelated"] })).toBe(false);
  });
  it("reconciles fixed and percentage surcharges, module distance, floor and VAT exactly", () => {
    const quote = calculateMarketplaceMatrixFee({
      base: d("80.00"), distanceKm: d("10"), modulePricing,
      surcharges: [
        { id: "fixed", stableKey: "FIXED_FEE", versionNumber: 1, calculationType: "FIXED", value: d("5"), reason: "Handling", customerMessage: "Handling", priority: 0 },
        { id: "pct", stableKey: "SURGE", versionNumber: 2, calculationType: "PERCENTAGE", value: d("0.1"), reason: "Demand", customerMessage: "Demand", priority: 1 },
      ],
      tax: { enabled: true, rate: d("0.15") },
    });
    expect(quote.items.map(item => item.amount.toFixed(2))).toEqual(["5.00", "8.00", "10.00", "7.00"]);
    expect(quote.subtotal.toFixed(2)).toBe("110.00");
    expect(quote.taxAmount.toFixed(2)).toBe("16.50");
    expect(quote.total.toFixed(2)).toBe("126.50");
    expect(quote.items[1].metadata).toMatchObject({ commercialSurchargeId: "pct", versionNumber: "2" });
  });
  it("does not invent a fee even if the region is high-risk, and blocks an excessive module fee", () => {
    const price = { base: d("80"), distanceKm: d("10"), surcharges: [], modulePricing: null, tax: { enabled: false, rate: d("0.15") } };
    expect(calculateMarketplaceMatrixFee(price).total.toFixed(2)).toBe("80.00");
    expect(() => calculateMarketplaceMatrixFee({ ...price, base: d("145"), modulePricing })).toThrow(/fee limit/);
  });
});
