import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { ModulePricePolicySchema, currentModulePricePolicy, moduleDeliveryAdjustments, withModuleDeliveryPricing, type ModulePriceSnapshot } from "@/lib/commercial/module-price-policy";
import type { PricingCalculationResult } from "@/lib/pricing/types";
const d = (value: string) => new Prisma.Decimal(value);
const snapshot: ModulePriceSnapshot = {
  moduleId: "module-a", moduleCode: "SPECIAL", updatedAt: "2026-12-23T00:00:00Z",
  policy: { additionalPerKmZar: "2.50", minimumDeliveryFeeZar: "100.00", maximumDeliveryFeeZar: "170.00", message: "Approved module distance fee" },
};
describe("authoritative optional module pricing", () => {
  it("keeps unmapped standard tariffs unchanged, and applies explicit distance and minimum amounts after base fees", () => {
    expect(moduleDeliveryAdjustments(d("70.00"), d("10"), null).subtotal.toFixed(2)).toBe("70.00");
    const price = moduleDeliveryAdjustments(d("70.00"), d("10"), snapshot);
    expect(price.subtotal.toFixed(2)).toBe("100.00");
    expect(price.items.map(item => [item.code, item.amount.toFixed(2)])).toEqual([["DISTANCE_FEE", "25.00"], ["MINIMUM_CHARGE_ADJUSTMENT", "5.00"]]);
    expect(price.items[0].metadata?.moduleVersion).toBe(snapshot.updatedAt);
  });
  it("rejects routes above a reviewed ceiling without silently discounting or undercharging", () => {
    expect(() => moduleDeliveryAdjustments(d("160"), d("10"), snapshot)).toThrow(/approved delivery fee limit/);
    expect(moduleDeliveryAdjustments(d("145"), d("10"), snapshot).subtotal.toFixed(2)).toBe("170.00");
    expect(ModulePricePolicySchema.safeParse({ ...snapshot.policy, maximumDeliveryFeeZar: "99.99" }).success).toBe(false);
  });
  it("recomputes VAT and all totals once without changing historical quote evidence", () => {
    const initial: PricingCalculationResult = {
      calculationVersion: "v1", currency: "ZAR", rawDistanceKm: d("10"), billableDistanceKm: d("10"),
      actualWeightKg: null, volumetricWeightKg: null, chargeableWeightKg: null,
      subtotal: d("70"), taxRate: d("0.15"), taxAmount: d("10.50"), total: d("80.50"),
      lineItems: [
        { code: "BASE_FEE", label: "Base", quantity: null, unitRate: null, amount: d("70") },
        { code: "VAT", label: "VAT", quantity: null, unitRate: d("0.15"), amount: d("10.50") },
      ],
    };
    const updated = withModuleDeliveryPricing(initial, snapshot, true);
    expect(updated.taxAmount.toFixed(2)).toBe("15.00");
    expect(updated.total.toFixed(2)).toBe("115.00");
    expect(updated.lineItems.filter(x => x.code === "VAT")).toHaveLength(1);
    expect(updated.lineItems.reduce((sum, x) => sum.add(x.amount), d("0")).toFixed(2)).toBe("115.00");
    expect(initial.total.toFixed(2)).toBe("80.50");
  });
  it("fails closed on disabled or malformed mapped modules", async () => {
    const db = { businessModule: { findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id:"module-a", code:"SPECIAL", updatedAt:new Date(), commercialPolicy:{ forged:"yes" } }) } } as never;
    await expect(currentModulePricePolicy("module-a", db)).rejects.toMatchObject({ code:"BUSINESS_MODULE_UNAVAILABLE" });
    await expect(currentModulePricePolicy("module-a", db)).rejects.toMatchObject({ code:"BUSINESS_MODULE_PRICING_INVALID" });
  });
});
