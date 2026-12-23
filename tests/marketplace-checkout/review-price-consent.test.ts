import { describe, expect, it } from "vitest";
import { revalidateMarketplaceCheckout } from "@/lib/marketplace-checkout/checkout-review.service";

function review(previous: string, current: string, modifier = "0.00") {
  const line = { lineReference: "item", offerReference: "offer", variantReference: "variant", storeReference: "seller",
    quantity: 1, priceVersion: "v1", publicationVersion: "publication", baseUnitPrice: previous, modifierUnitTotal: "0.00", lineTotal: previous };
  return revalidateMarketplaceCheckout({
    checkoutId: "basket", checkoutReference: "checkout", reviewVersion: 2, commissionPolicyVersion: "commission",
    serviceAreaReference: "area", groups: [{ storeReference: "seller", pickupLocationReference: "pickup",
      fulfilmentMode: "COURIER_DELIVERY", lines: [line], deliveryFee: "20.00" }],
    quoteAdapter: { quoteStoreGroup: async () => ({ fee: "25.00", currency: "ZAR", publicReference: "quote",
      version: "v1", expiresAt: new Date(Date.now() + 60_000), serviceabilityReference: "area", serviceLevel: "SAME_DAY" }) },
    resolveLine: async () => ({ ...line, available: true, modifierValid: true, priceVersion: "v2",
      baseUnitPrice: current, modifierUnitTotal: modifier, lineTotal: (Number(current) + Number(modifier)).toFixed(2) }),
  });
}

describe("customer consent for reviewed prices", () => {
  it.each([
    ["99.99", "100.00", "CHANGES_REQUIRED", ["PRICE_INCREASE"]],
    ["10.00", "9.99", "READY_FOR_REVIEW", ["PRICE_DECREASE"]],
    ["10.00", "10.00", "READY_FOR_REVIEW", []],
  ] as const)("compares %s to %s once, even with a new price version", async (oldPrice, next, status, changes) => {
    const result = await review(oldPrice, next);
    expect(result.status).toBe(status);
    expect(result.changes.map(change => change.type)).toEqual([...changes, "DELIVERY_FEE_CHANGED"]);
  });
  it("requires a new review when options change the price", async () => {
    const result = await review("10.00", "10.00", "2.00");
    expect(result.status).toBe("CHANGES_REQUIRED");
    expect(result.changes.map(change => change.type)).toContain("MODIFIER_CHANGED");
    expect(result.grandTotal).toBe("37.00");
  });
});

it("checks each option even if the aggregate amount is unchanged", async () => {
  const { sameModifierSelection } = await import("@/lib/marketplace-checkout/modifier-snapshot");
  const one = { groupReference: "extras", optionReference: "1", optionName: "Sauce", quantity: 1, priceDelta: "1.00" };
  const two = { ...one, optionReference: "2", optionName: "Cheese", priceDelta: "2.00" };
  expect(sameModifierSelection([one, two], [two, one])).toBe(true);
  expect(sameModifierSelection([one, two], [one, one])).toBe(false);
  expect(sameModifierSelection([one, two], [{ ...one, priceDelta: "2.00" }, { ...two, priceDelta: "1.00" }])).toBe(false);
});
