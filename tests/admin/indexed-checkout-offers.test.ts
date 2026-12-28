import { expect, it } from "vitest";
import { countIndexedCheckoutOffers } from "@/lib/admin/indexed-checkout-offers";

it("counts each matching offer and price once, ignoring unavailable, mismatched and unapproved listings", () => {
  const offer = { offerId: "approved", priceVersionId: "current" };
  const row = { ...offer, stocked: true };
  expect(countIndexedCheckoutOffers([], [row])).toBe(0);
  expect(countIndexedCheckoutOffers([offer], [
    { ...row, stocked: null }, { ...row, stocked: false },
    { ...row, offerId: "other" }, { ...row, priceVersionId: "stale" },
  ])).toBe(0);
  expect(countIndexedCheckoutOffers([offer, offer], [row, row])).toBe(1);
});
