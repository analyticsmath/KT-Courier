import { describe, expect, it } from "vitest";
import { quantityControls } from "@/lib/catalog/order-quantity";
import { hasConfirmedNonStockOffer, availabilityLabel } from "@/lib/storefront/storefront-availability-policy";
import { StoreOfferCreateSchema } from "@/lib/validation/catalog";

describe("offer-specific purchase controls", () => {
  it("respects the selected seller's minimum, step and cart ceiling", () => {
    const bulk = { minimumQuantity: 12, quantityStep: 6 };
    expect(quantityControls(bulk, 12)).toEqual({ valid: true, previous: null, next: 18 });
    expect(quantityControls(bulk, 96)).toEqual({ valid: true, previous: 90, next: null });
    expect(quantityControls({ minimumQuantity: 1, quantityStep: 1 }, 12)).toEqual({ valid: true, previous: 11, next: 13 });
    expect(quantityControls(null, 99).next).toBeNull();
  });
  it("gives older carts a route back to a valid quantity", () => {
    const bulk = { minimumQuantity: 12, quantityStep: 6 };
    expect(quantityControls(bulk, 2)).toEqual({ valid: false, previous: null, next: 12 });
    expect(quantityControls(bulk, 17)).toEqual({ valid: false, previous: 12, next: 18 });
  });
  it("rejects unsellable draft quantities", () => {
    for (const field of [StoreOfferCreateSchema.shape.quantityStep, StoreOfferCreateSchema.shape.minimumQuantity]) {
      for (const value of ["0", "1.5", "100"]) expect(field.safeParse(value).success).toBe(false);
      expect(field.safeParse("12").success).toBe(true);
    }
  });
  it.each(["MADE_TO_ORDER", "UNTRACKED"] as const)("requires a matching live offer before ordering %s", availability => {
    expect(hasConfirmedNonStockOffer({ availability })).toBe(false);
    expect(hasConfirmedNonStockOffer({ availability, acceptsOrdersWithoutStockCount: true })).toBe(true);
    expect(availabilityLabel(availability, true)).not.toBe("In stock");
  });
  it.each(["OUT_OF_STOCK", "NOT_AVAILABLE_IN_AREA", "CONFIRM_AT_CHECKOUT"] as const)("does not override %s", availability => {
    expect(hasConfirmedNonStockOffer({ availability, acceptsOrdersWithoutStockCount: true })).toBe(false);
  });
});
