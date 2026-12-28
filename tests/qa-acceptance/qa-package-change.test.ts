import { describe, expect, it } from "vitest";
import type { TrustedPackageVersion } from "@/lib/marketplace-checkout/parcel-classification";
import { qaPackageChange } from "@/lib/qa-acceptance/package-review";

const original = {
  storeId: "live", offerReference: "apples", publicationVersion: "5", variantReference: "bag",
  authorityReference: "vendor_catalog_packaging:apples", modifiers: [], packingRule: "SINGLE_PREPACKAGED_UNIT",
  lengthCm: 25, widthCm: 20, heightCm: 15, weightKg: 2.1,
} satisfies TrustedPackageVersion["packages"][number];
const testEntry = {
  ...original, storeId: "qa", offerReference: "stand", variantReference: "black", publicationVersion: "7",
  authorityReference: "qa-synthetic-pkg:run1:stand:v7",
  qaScope: { qaAcceptanceOnly: true as const, runReference: "run1", storeId: "qa" },
};
const active: TrustedPackageVersion = {
  version: 3, status: "ACTIVE", createdByUserId: "owner", approvedByUserId: "reviewer",
  approvedAt: "2026-11-05T10:00:00Z", effectiveFrom: "2026-11-04T10:00:00Z",
  effectiveTo: "2027-01-01T10:00:00Z", packages: [original],
};
const draft: TrustedPackageVersion = {
  ...active, version: 5, status: "DRAFT", approvedAt: null, approvedByUserId: null,
  packages: [original, testEntry],
};

describe("isolated package reviews", () => {
  it("presents only the matching test change, never a global commercial draft", () => {
    expect(qaPackageChange(draft, active)).toEqual(testEntry);
    expect(qaPackageChange({ ...draft, version: 4, packages: [original] }, active)).toBeNull();
    expect(qaPackageChange({ ...draft, packages: [original, { ...testEntry, publicationVersion: "8" }] }, active)).toBeNull();
  });
  it("rejects changes to existing live measurements, scope and expiry", () => {
    expect(qaPackageChange({ ...draft, packages: [testEntry] }, active)).toBeNull();
    expect(qaPackageChange({ ...draft, packages: [{ ...original, weightKg: 1 }, testEntry] }, active)).toBeNull();
    expect(qaPackageChange({ ...draft, effectiveTo: null }, active)).toBeNull();
    expect(qaPackageChange({ ...draft, packages: [original, { ...testEntry, storeId: "other" }] }, active)).toBeNull();
    expect(qaPackageChange(draft, { ...active, version: 6 })).toBeNull();
  });
});
