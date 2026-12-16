import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { selectEligibleSellableOffersForStore } from "@/lib/admin/store-sellable-offer-proof";

describe("store checkout proof catalog pagination", () => {
  it("finds a valid older offer even when the first 25 published offers cannot be sold", async () => {
    const offer = (id: string) => ({
      id, fulfilmentMode: "STORE_PICKUP", publicReference: "offer-" + id, version: 1,
      sellingUnit: "EACH", minimumQuantity: 1, currentPriceVersionId: "price-" + id,
      variantId: "variant-" + id,
      variant: { id: "variant-" + id, publicReference: "var-" + id },
      product: { id: "product-" + id, publicReference: "prod-" + id, title: "Test product",
        media: [{ variantId: null, asset: { status: "READY" } }] },
      modifierGroups: [],
    });
    const first = Array.from({ length: 25 }, (_, index) => offer(String(index)));
    const last = offer("older");
    const findMany = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce([last]);
    const priceFindMany = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{
      id: "price-older", offerId: "older", publicReference: "price-ref", amount: new Prisma.Decimal("10.00"), currency: "ZAR", volumeTiers: [],
    }]);
    const inventoryFindMany = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
      { offerId: "older", trackingMode: "UNTRACKED", allowBackorder: false, levels: [] },
    ]);
    const db = { storeCatalogOffer: { findMany }, storeOfferPriceVersion: { findMany: priceFindMany }, catalogInventoryItem: { findMany: inventoryFindMany } };
    const result = await selectEligibleSellableOffersForStore(db as unknown as Prisma.TransactionClient, "store");
    expect(result.map(row => row.offerReference)).toEqual(["offer-older"]);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1]?.[0]).toMatchObject({ cursor: { id: "24" }, skip: 1, take: 25 });
    expect(result[0]?.priceVersionReference).toBe("price-ref");
  });
});
