import { beforeEach, describe, expect, it, vi } from "vitest";
const authority = vi.hoisted(() => ({ assert: vi.fn() }));
vi.mock("@/lib/storefront/store-live-authority", () => ({ assertStoreCurrentlySellingLive: authority.assert }));
vi.mock("@/lib/testing/safe-postgres-validator", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/testing/safe-postgres-validator")>(),
  isLocalFullFlowAllowed: () => false,
}));
import { createPrismaMarketplaceReviewRepository } from "@/lib/marketplace-checkout/prisma-review-composition.repository";

describe("live marketplace settlement agreement binding", () => {
  beforeEach(() => { authority.assert.mockReset().mockResolvedValue("approved-plan"); });
  const checkout = { sourceGroups: [{ id: "group", storeId: "store" }] };
  const result = { revalidatedGroups: [{ storeReference: "store" }] };

  it("never falls back to a newer unreviewed commission plan if the approved plan is no longer available", async () => {
    const db = {
      store: { findUnique: vi.fn().mockResolvedValue({ id: "store", slug: "store", status: "ACTIVE" }) },
      storeSellerLegalIdentity: { findFirst: vi.fn().mockResolvedValue({ id: "seller" }) },
      commissionPlan: { findUnique: vi.fn().mockResolvedValue(null), findFirst: vi.fn(), create: vi.fn() },
      subscriptionEntitlementGrant: { findFirst: vi.fn() },
    };
    const repository = createPrismaMarketplaceReviewRepository(db);
    await expect(repository.freezeSettlementEvidence({ checkout, result } as never)).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(authority.assert).toHaveBeenCalledWith(db, "store", expect.any(Date), "CHECKOUT_REVIEW_REQUIRED");
    expect(db.commissionPlan.findUnique).toHaveBeenCalledWith({
      where: { id: "approved-plan", subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: "STORE:store", currency: "ZAR", status: "ACTIVE" },
      include: { rules: { orderBy: { priority: "asc" } } },
    });
    expect(db.commissionPlan.findFirst).not.toHaveBeenCalled();
    expect(db.commissionPlan.create).not.toHaveBeenCalled();
    expect(db.subscriptionEntitlementGrant.findFirst).not.toHaveBeenCalled();
  });

  it("fails closed even if an authority response lacks its selected agreement ID", async () => {
    authority.assert.mockResolvedValue(null);
    const db = {
      store: { findUnique: vi.fn().mockResolvedValue({ id: "store", slug: "store", status: "ACTIVE" }) },
      storeSellerLegalIdentity: { findFirst: vi.fn().mockResolvedValue({ id: "seller" }) },
      commissionPlan: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    };
    await expect(createPrismaMarketplaceReviewRepository(db).freezeSettlementEvidence({ checkout, result } as never))
      .rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(db.commissionPlan.findUnique).not.toHaveBeenCalled();
    expect(db.commissionPlan.findFirst).not.toHaveBeenCalled();
    expect(db.commissionPlan.create).not.toHaveBeenCalled();
  });

  it("does not read or create a commission plan when live authorization fails", async () => {
    authority.assert.mockRejectedValue(new Error("no independently approved plan"));
    const db = {
      store: { findUnique: vi.fn().mockResolvedValue({ id: "store", slug: "store", status: "ACTIVE" }) },
      commissionPlan: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    };
    await expect(createPrismaMarketplaceReviewRepository(db).freezeSettlementEvidence({ checkout, result } as never))
      .rejects.toThrow("no independently approved plan");
    expect(db.commissionPlan.findUnique).not.toHaveBeenCalled();
    expect(db.commissionPlan.findFirst).not.toHaveBeenCalled();
    expect(db.commissionPlan.create).not.toHaveBeenCalled();
  });
});
