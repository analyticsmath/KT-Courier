import { describe, expect, it, vi } from "vitest";
import { loadCommerciallyEligibleMarketplaceStoreIds } from "@/lib/production-readiness/commission-plan-coverage";
import { inspectStoreCertificationReview } from "@/lib/production-readiness/store-certification-review";

describe("independent marketplace scope", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const valid = { status: "APPROVED", preparedByUserId: "maker", approvedByUserId: "reviewer", approvedAt: new Date("2026-12-19T00:00:00Z"), expiresAt: new Date("2026-12-21T00:00:00Z") };
  it("a legacy self-reviewed or future-dated storefront cannot put other stores behind its commission gate", async () => {
    const rows = [
      { id: "eligible", checkoutCertification: valid },
      { id: "self-reviewed", checkoutCertification: { ...valid, approvedByUserId: "maker" } },
      { id: "future", checkoutCertification: { ...valid, approvedAt: new Date("2026-12-21T00:00:00Z") } },
      { id: "expired", checkoutCertification: { ...valid, expiresAt: now } },
      { id: "no-maker", checkoutCertification: { ...valid, preparedByUserId: "" } },
      { id: "missing", checkoutCertification: null },
    ];
    const findMany = vi.fn(async () => rows);
    expect(await loadCommerciallyEligibleMarketplaceStoreIds({ store: { findMany, count: async () => rows.length } }, now))
      .toEqual({ commerciallyEligibleStoreIds: ["eligible"], activeBusinessAccountCount: rows.length });
  });
  it("invalid date evidence is not ready", () => {
    expect(inspectStoreCertificationReview({ ...valid, expiresAt: new Date(NaN), approvedAt: new Date(NaN) }, now))
      .toEqual({ approved: false, independent: true, current: false });
  });
});
