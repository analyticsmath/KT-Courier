import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { diagnoseStoreOffersSellability } from "@/lib/admin/store-offer-diagnostics.service";

const packaging = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("@/lib/services/catalog-packaging.service", () => ({
  listCatalogPackagingForOffers: packaging, PACKAGING_PREFIX: "vendor_catalog_packaging:",
}));
vi.mock("@/lib/admin/store-sellable-offer-proof", () => ({ loadActiveParcelProfilesForProof: async () => [] }));

const source = {
  id: "offer", publicReference: "CO-older", productId: "internal-id", version: 4, status: "ACTIVE",
  publicationStatus: "PUBLISHED", fulfilmentMode: "STORE_PICKUP", inventoryTrackingMode: "TRACKED", minimumQuantity: 3,
  storeSku: "TEST", product: {
    title: "Coffee", publicReference: "CP-visible", status: "ACTIVE", moderationStatus: "APPROVED",
    productTypeDefinition: { status: "ACTIVE" }, primaryCategory: { status: "ACTIVE" },
    media: [{ role: "PRIMARY", variantId: null, asset: { status: "READY", privacyInspectionPassed: true, storageConfirmedAt: new Date(), validatedAt: new Date() } }],
  },
  variant: { status: "ACTIVE", publicReference: "var", title: "Large" },
  currentPriceVersionId: "published", currentPriceVersion: {
    id: "published", publicReference: "approved", offerId: "offer", status: "ACTIVE",
    currency: "ZAR", amount: new Prisma.Decimal(85), effectiveFrom: new Date(0), effectiveUntil: null,
  },
  modifierGroups: [],
  inventoryItem: { trackingMode: "TRACKED", levels: [1, 2].map(available => ({ available, location: { status: "ACTIVE" } })) },
};
function database(row: unknown) {
  return { store: { findUnique: vi.fn().mockResolvedValue({ id: "seller", name: "Vendor" }) },
    storeCatalogOffer: { count: vi.fn().mockResolvedValue(101), findMany: vi.fn().mockResolvedValue([row]) } };
}
describe("store offer review", () => {
  it("retrieves the last page and examines the linked price and stock at one location", async () => {
    const db = database(source);
    const report = await diagnoseStoreOffersSellability("seller", { db: db as never, page: "2", trustedPackageVersions: [] });
    expect(report).toMatchObject({ page: 2, pageCount: 2, totalOffers: 101, sellableCount: 0 });
    expect(db.storeCatalogOffer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 100, take: 100, include: expect.objectContaining({ currentPriceVersion: true }),
    }));
    expect(packaging).toHaveBeenCalledWith("seller", ["CO-older"]);
    expect(report?.offers[0].failedReasonCodes).toEqual(["INVENTORY_UNAVAILABLE"]);
    expect(report?.offers[0].repairLinks[0].href).toBe("/admin/catalog/products/internal-id");
  });
  it("distinguishes an absent public listing from a missing source publication and a current listing", async () => {
    const document = { offerId: "offer", storeId: "seller", status: "ACTIVE", searchable: true, priceVersionId: "published" };
    for (const [publicationSnapshots, state] of [
      [[], "REVIEW_PUBLICATION"], [[{ storefrontDocument: null }], "NEEDS_REFRESH"],
      [[{ storefrontDocument: { ...document, priceVersionId: "old" } }], "NEEDS_REFRESH"],
      [[{ storefrontDocument: document }], "CURRENT"],
    ] as const) {
      const db = database({ ...source, publicationSnapshots });
      const report = await diagnoseStoreOffersSellability("seller", { db: db as never, trustedPackageVersions: [] });
      expect(report?.offers[0].listingState).toBe(state);
    }
  });
  it("uses the admin detail route for the actual product and never a seller-only URL", async () => {
    const db = database({ ...source, status: "SUBMITTED", product: { ...source.product, status: "DRAFT", media: [] },
      currentPriceVersion: null, currentPriceVersionId: null });
    const report = await diagnoseStoreOffersSellability("seller", { db: db as never, page: "x", trustedPackageVersions: [] });
    expect(report?.page).toBe(1);
    expect(report?.offers[0].failedReasonCodes).toContain("ACTIVE_ZAR_PRICE_MISSING");
    expect(report?.offers[0].repairLinks.map(link => link.href)).toEqual(["/admin/catalog/products/internal-id"]);
  });
});

it("distinguishes expired packaging and a pending replacement from the offer revision", async () => {
  const db = database({ ...source, fulfilmentMode: "COURIER_DELIVERY" });
  const now = new Date("2026-12-29T00:00:00Z");
  const draft = {
    version: 3, status: "DRAFT" as const, createdByUserId: "author",
    approvedAt: null, approvedByUserId: null,
    effectiveFrom: "2026-10-24T14:00:00Z", effectiveTo: now.toISOString(),
    packages: [{ storeId: "seller", offerReference: source.publicReference, variantReference: "var",
      publicationVersion: "4", modifiers: [], packingRule: "SINGLE_PREPACKAGED_UNIT" as const,
      lengthCm: 25, widthCm: 20, heightCm: 15, weightKg: 2.1, authorityReference: "vendor-measurements" }],
  };
  const elapsed = await diagnoseStoreOffersSellability("seller", { db: db as never, now, trustedPackageVersions: [draft] });
  expect(elapsed?.offers[0].failedReasonCodes).toContain("TRUSTED_PACKAGE_EXPIRED");
  const pending = await diagnoseStoreOffersSellability("seller", {
    db: db as never, now, trustedPackageVersions: [draft, { ...draft, version: 6, effectiveTo: null }],
  });
  expect(pending?.offers[0].checks.find(c => c.code === "TRUSTED_PACKAGE_PENDING_APPROVAL_OR_ACTIVATION")?.detail)
    .toContain("Packaging v6 for offer revision 4");
});

it("never copies a pending or expired version into the next commercial draft", async () => {
  const { pickEffectiveActivePackageVersion } = await import("@/lib/marketplace-checkout/effective-packaging");
  const now = new Date("2026-12-29T00:00:00Z");
  const active = {
    version: 1, status: "ACTIVE" as const, createdByUserId: "author", approvedByUserId: "other",
    approvedAt: "2026-10-24T15:00:00Z", effectiveFrom: "2026-10-24T14:00:00Z", effectiveTo: null, packages: [],
  };
  const expired = { ...active, version: 3, effectiveTo: now.toISOString() };
  const draft = { ...active, version: 5, status: "DRAFT" as const };
  expect(pickEffectiveActivePackageVersion([expired, draft], now)).toBeNull();
  expect(pickEffectiveActivePackageVersion([expired, active, draft], now)).toBe(active);
});
