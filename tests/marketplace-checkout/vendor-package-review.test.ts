import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ settings: vi.fn(), declaration: vi.fn(), store: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  marketplaceCheckout: { findUnique: async () => ({ reviewVersion: 1, lines: [{ reviewVersion: 1, offerReference: "offer", variantReference: "variant", publicationVersion: "1", quantity: 1, modifiers: [] }] }) },
  storeCatalogOffer: { findMany: async () => [{ publicReference: "offer", variant: { publicReference: "variant" }, version: 1 }] },
  store: { findUnique: mocks.store },
  systemSetting: { findMany: async (input: { where: { key: { in?: string[] } } }) => {
    if (!input.where.key.in) return mocks.settings();
    const row = await mocks.declaration(input);
    return row ? [{ key: "vendor_catalog_packaging:offer", value: { storeId: "store", offerReference: "offer", ...row.value } }] : [];
  } },
} }));
vi.mock("@/lib/commercial/parcel-profiles", () => ({ publicParcelProfiles: async () => [
  { id: "small", stableKey: "SMALL", versionNumber: 1, lengthCm: 30, widthCm: 20, heightCm: 10, maximumWeightKg: 5 },
  { id: "medium", stableKey: "MEDIUM", versionNumber: 1, lengthCm: 50, widthCm: 40, heightCm: 30, maximumWeightKg: 15 },
  { id: "large", stableKey: "LARGE", versionNumber: 1, lengthCm: 70, widthCm: 50, heightCm: 50, maximumWeightKg: 30 },
] }));
import { classifyPersistedCheckoutParcel } from "@/lib/marketplace-checkout/parcel-configuration.service";
const version = { version: 1, status: "ACTIVE", effectiveFrom: "2026-01-01T00:00:00Z", effectiveTo: null, createdByUserId: "author", approvedByUserId: "reviewer", approvedAt: "2026-01-01T00:00:00Z", packages: [{ storeId: "store", offerReference: "offer", variantReference: "variant", publicationVersion: "1", modifiers: [], packingRule: "SINGLE_PREPACKAGED_UNIT", lengthCm: 20, widthCm: 15, heightCm: 5, weightKg: 1, authorityReference: "vendor_catalog_packaging:offer:reviewed-revision" }] };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.mockResolvedValue({ isQaAcceptance: false });
  mocks.settings.mockImplementation(async () => [{ value: structuredClone(version), updatedAt: new Date() }]);
});
it("uses independently approved measurements only while their vendor evidence is current", async () => { mocks.declaration.mockResolvedValue({ value: { revision: "reviewed-revision" } }); expect(await classifyPersistedCheckoutParcel("checkout", "store")).toMatchObject({ status: "CLASSIFIED", sizeClass: "SMALL" }); mocks.declaration.mockResolvedValue({ value: { revision: "updated-unreviewed-revision" } }); expect(await classifyPersistedCheckoutParcel("checkout", "store")).toMatchObject({ status: "UNKNOWN", reason: "TRUSTED_PACKAGE_SOURCE_MISSING" }); });
it("fails closed if reviewed vendor evidence disappears", async () => { mocks.declaration.mockResolvedValue(null); expect(await classifyPersistedCheckoutParcel("checkout", "store")).toMatchObject({ status: "UNKNOWN" }); });
it("refuses parcel classification when the referenced store record is missing", async () => {
  mocks.store.mockResolvedValue(null);
  mocks.declaration.mockResolvedValue({ value: { revision: "reviewed-revision" } });

  expect(await classifyPersistedCheckoutParcel("checkout", "store")).toMatchObject({
    status: "UNKNOWN",
    reason: "STORE_NOT_FOUND",
    sizeClass: null,
  });
});
it("isolates QA synthetic packaging from commercial stores and allows matching QA stores only", async () => {
  const qaOnlyVersion = {
    ...structuredClone(version),
    packages: [{
      storeId: "store",
      offerReference: "offer",
      variantReference: "variant",
      publicationVersion: "1",
      modifiers: [],
      packingRule: "SINGLE_PREPACKAGED_UNIT",
      lengthCm: 20,
      widthCm: 15,
      heightCm: 5,
      weightKg: 1,
      authorityReference: "qa-synthetic-pkg:offer:1",
      qaScope: { qaAcceptanceOnly: true, runReference: "QARUN-TEST-001", storeId: "store" },
    }],
  };
  mocks.settings.mockImplementation(async () => [{ value: structuredClone(qaOnlyVersion), updatedAt: new Date() }]);
  mocks.store.mockResolvedValue({ isQaAcceptance: false });
  expect(await classifyPersistedCheckoutParcel("checkout", "store")).toMatchObject({
    status: "UNKNOWN",
    reason: "QA_SYNTHETIC_PACKAGING_NOT_COMMERCIAL",
  });
  mocks.store.mockResolvedValue({ isQaAcceptance: true });
  expect(await classifyPersistedCheckoutParcel("checkout", "store")).toMatchObject({
    status: "CLASSIFIED",
    sizeClass: "SMALL",
  });
  expect(await classifyPersistedCheckoutParcel("checkout", "other-store")).toMatchObject({
    status: "UNKNOWN",
    reason: "TRUSTED_PACKAGE_SOURCE_MISSING",
  });
});

it("checks holds once per cart, including pre-existing multi-unit selections, and leaves signed evidence intact", async () => {
  const { currentPackageEvidence } = await import("@/lib/marketplace-checkout/current-package-evidence");
  const { TrustedPackageVersionSchema } = await import("@/lib/marketplace-checkout/parcel-classification");
  const single = version.packages[0];
  const box = { storeId: "store", packingRule: "MEASURED_SEALED_CONSIGNMENT",
    lines: [{ offerReference: "offer", variantReference: "variant", publicationVersion: "1", modifiers: [], quantity: 2 }],
    weightKg: 2, lengthCm: 22, widthCm: 18, heightCm: 12, authorityReference: "sealed-carton-002" };
  const history = Array.from({ length: 30 }, (_, i) => TrustedPackageVersionSchema.parse({
    ...version, version: i + 1, bundles: [box],
  }));
  const findMany = vi.fn().mockResolvedValue([
    { key: "vendor_catalog_packaging:offer", value: { storeId: "store", offerReference: "offer", revision: "reviewed-revision" } },
    { key: "catalog_package_hold:offer", value: { storeId: "store" } },
  ]);
  const filtered = await currentPackageEvidence({ systemSetting: { findMany } } as never, history, "store", ["offer", "offer"]);
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(filtered.every(v => !v.packages.length && !v.bundles?.length)).toBe(true);
  expect(history[0].packages).toEqual([single]);
  expect(history[0].bundles).toEqual([box]);
});
