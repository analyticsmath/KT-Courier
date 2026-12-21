import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { parcelCouponDiscount, applyParcelCouponCalculation } from "@/lib/promotions/parcel-coupon-policy";
import { evaluateTargeting } from "@/lib/promotions/promotion-targeting-policy";
import { AdminPromotionDraftSchema } from "@/lib/promotions/admin-promotions.service";
import { randomUUID } from "node:crypto";
import type { PricingCalculationResult } from "@/lib/pricing/types";

const d = (n: string | number) => new Prisma.Decimal(n);
const terms = { discountMechanism: "PERCENTAGE", percentageValue: d(1500), fixedAmount: null, maximumDiscountAmount: null, minimumEligibleSubtotal: null };
const calculation: PricingCalculationResult = {
  calculationVersion: "test", currency: "ZAR", rawDistanceKm: d(10), billableDistanceKm: d(10), actualWeightKg: d(1), volumetricWeightKg: null, chargeableWeightKg: d(1),
  lineItems: [{ code: "BASE_FEE", label: "Base", quantity: null, unitRate: null, amount: d(100) }, { code: "VAT", label: "VAT", quantity: null, unitRate: d("0.15"), amount: d(15) }],
  subtotal: d(100), taxRate: d("0.15"), taxAmount: d(15), total: d(115),
};
describe("Parcel fare coupon policy", () => {
  it("calculates percentage in basis points and recalculates VAT on the discounted fare", () => {
    const discount = parcelCouponDiscount(d(100), terms)!;
    expect(discount.toFixed(2)).toBe("15.00");
    const result = applyParcelCouponCalculation(calculation, discount);
    expect(result.subtotal.toFixed(2)).toBe("85.00");
    expect(result.taxAmount.toFixed(2)).toBe("12.75");
    expect(result.total.toFixed(2)).toBe("97.75");
    expect(result.lineItems.reduce((sum,l) => sum.plus(l.amount),d(0)).eq(result.total)).toBe(true);
    expect(result.lineItems.find(l=>l.code==="COUPON_DISCOUNT")?.amount.toFixed(2)).toBe("-15.00");
    expect(calculation.total.toFixed(2)).toBe("115.00");
  });
  it("honors minimum spend, discount cap and a positive usable payment balance", () => {
    expect(parcelCouponDiscount(d(30), {...terms, minimumEligibleSubtotal: d(31)})).toBeNull();
    expect(parcelCouponDiscount(d(100), {...terms, maximumDiscountAmount: d(5)})?.toFixed(2)).toBe("5.00");
    expect(parcelCouponDiscount(d(30), {...terms, discountMechanism: "FIXED_AMOUNT", fixedAmount: d(50)})?.toFixed(2)).toBe("28.00");
    expect(parcelCouponDiscount(d(2), terms)).toBeNull();
    expect(parcelCouponDiscount(d(100), {...terms, percentageValue: d(10001)})).toBeNull();
    expect(() => applyParcelCouponCalculation(calculation,d(100))).toThrow();
  });
  it("does not let parcel-only offers apply to marketplace merchandise", () => {
    const line = { storeId: "s", categoryId: "c", productId: "p", variantId: "v", deliveryRegion: "r", deliveryServiceType: "d" };
    const parcel = { type: "ALL_ELIGIBLE_PARCEL_DELIVERIES", mode: "INCLUDE", targetReference: "*" } as const;
    expect(evaluateTargeting([parcel],line)).toBe(false);
    expect(evaluateTargeting([parcel,{type:"ALL_ELIGIBLE_MARKETPLACE_LINES",mode:"INCLUDE",targetReference:"*"}],line)).toBe(true);
    expect(evaluateTargeting([parcel,{type:"PRODUCT",mode:"INCLUDE",targetReference:"other"}],line)).toBe(false);
  });
  it("requires a coupon for parcel or combined channel while preserving marketplace defaults", () => {
    const draft = { requestId: randomUUID(), name: "Fare offer", description: "A prospective discount", mechanism: "FIXED_AMOUNT", value: "10.00", proposedBudget: "100.00", startsAt:"2026-12-20T00:00:00Z", endsAt:"2026-12-25T00:00:00Z", globalLimit:10, perCustomerLimit:1 };
    expect(AdminPromotionDraftSchema.parse(draft).channel).toBe("MARKETPLACE");
    expect(AdminPromotionDraftSchema.safeParse({...draft,channel:"PARCEL"}).success).toBe(false);
    expect(AdminPromotionDraftSchema.safeParse({...draft,channel:"BOTH",coupon:"ABC123"}).success).toBe(true);
  });
});
