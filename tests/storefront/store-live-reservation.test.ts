import { describe, expect, it } from "vitest";
import { sellableStoreOfferWhere } from "@/lib/storefront/store-live-authority";

const at = new Date("2026-12-17T00:00:00Z");
const hold = { checkoutId: "owner-checkout", commercialFingerprint: "review-fingerprint", offerReferences: ["last-offer"] };
describe("reservation-aware store checkout capability", () => {
  it("does not count reserved stock for public listing or a new review", () => {
    const where = sellableStoreOfferWhere("store-a", at);
    expect(where.storeId).toBe("store-a");
    expect(where.currentPriceVersion).toEqual({
      status: "ACTIVE", effectiveFrom: { lte: at }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: at } }],
    });
    expect(where).not.toHaveProperty("priceVersions");
    expect(where.OR).toHaveLength(2);
    expect(JSON.stringify(where)).not.toContain("marketplaceReservationItems");
    expect(where.OR?.[1]).toEqual({ inventoryItem: { levels: { some: { available: { gte: 1 }, location: { status: "ACTIVE" } } } } });
  });
  it("permits only the active, unexpired and unpaid hold for this checkout, accepted fingerprint and reviewed offer", () => {
    const where = sellableStoreOfferWhere("store-a", at, hold);
    expect(where).toMatchObject({ storeId: "store-a", status: "ACTIVE", publicationStatus: "PUBLISHED", currentPriceVersionId: { not: null } });
    expect(where.OR?.[2]).toEqual({
      publicReference: { in: ["last-offer"] },
      inventoryItem: { levels: { some: {
        reserved: { gt: 0 }, location: { status: "ACTIVE" },
        marketplaceReservationItems: { some: { quantity: { gt: 0 }, reservation: {
          checkoutId: "owner-checkout", commercialFingerprint: "review-fingerprint",
          status: "ACTIVE", expiresAt: { gt: at }, paymentId: null,
        } } },
      } } },
    });
  });
  it.each([{ ...hold, checkoutId: "" }, { ...hold, commercialFingerprint: "" }, { ...hold, offerReferences: [] }])("does not grant stock privilege from incomplete accepted evidence", invalid => {
    expect(sellableStoreOfferWhere("store-a", at, invalid).OR).toHaveLength(2);
  });
});


it("requires an enabled public marketplace or hybrid module for each mapped sellable product", () => {
  expect(sellableStoreOfferWhere("store-a", new Date()).product).toEqual({
    primaryCategory: { OR: [
      { businessModuleId: null },
      { businessModule: { enabled: true, publicEnabled: true, archivedAt: null, kind: { in: ["MARKETPLACE", "HYBRID"] } } },
    ] },
  });
});
