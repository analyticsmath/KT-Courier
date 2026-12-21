import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CUSTOMER_REWARD_POLICY } from "@/lib/rewards/customer-reward-policy";

const mock = vi.hoisted(() => ({
  requireRole: vi.fn(), requireBusinessPage: vi.fn(), account: vi.fn(),
  redemptions: vi.fn(), cashbackOffers: vi.fn(), cashbackHistory: vi.fn(), policy: vi.fn(), offersOpen: vi.fn(),
}));
vi.mock("next/font/local", () => ({ default: () => ({ className: "", variable: "" }) }));
vi.mock("@/lib/auth/guards", () => ({ requireRole: mock.requireRole }));
vi.mock("@/lib/client-platform/business-auth", () => ({ requireBusinessPage: mock.requireBusinessPage }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  user: { findUnique: mock.account },
  promotionRedemption: { findMany: mock.redemptions },
  customerCashbackOffer: { findMany: mock.cashbackOffers },
  customerCashbackEvaluation: { findMany: mock.cashbackHistory },
} }));
vi.mock("@/lib/rewards/customer-reward-configuration", () => ({ loadCustomerRewardPolicy: mock.policy }));
vi.mock("@/lib/promotions/production-lock", () => ({ promotionsProductionReady: mock.offersOpen }));
import PromotionsPage from "@/app/(account)/account/promotions/page";
import StoreReferralsPage from "@/app/(store)/store/referrals/page";

describe("ordinary referral and customer offers pages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.requireRole.mockResolvedValue({ id: "customer-own" });
    mock.requireBusinessPage.mockResolvedValue({ owner: true, store: { id: "store-own", name: "Owned storefront", status: "ACTIVE" } });
    mock.account.mockResolvedValue({ createdAt: new Date() });
    mock.redemptions.mockResolvedValue([]);
    mock.cashbackOffers.mockResolvedValue([]);
    mock.cashbackHistory.mockResolvedValue([]);
    mock.policy.mockResolvedValue({ ...DEFAULT_CUSTOMER_REWARD_POLICY, referralRewardZar: "8.00", firstStoreDiscountZar: "42.00" });
    mock.offersOpen.mockReturnValue(true);
  });

  it("shows configured amounts and scopes every promotion record to the authenticated customer", async () => {
    const html = renderToStaticMarkup(await PromotionsPage());
    expect(html).toContain("42.00");
    expect(html).toContain("R8.00");
    expect(html).toContain("not valid on parcel delivery");
    expect(html).toContain("Registration alone does not earn a reward");
    expect(mock.requireRole).toHaveBeenCalledWith("CUSTOMER");
    expect(mock.account).toHaveBeenCalledWith({ where: { id: "customer-own" }, select: { createdAt: true } });
    expect(mock.cashbackHistory).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: "customer-own" }) }));
    expect(mock.redemptions).toHaveBeenCalledWith(expect.objectContaining({ where: { customerUserId: "customer-own" } }));
  });

  it("does not invent an amount or present an available offer when configuration is unavailable", async () => {
    mock.policy.mockRejectedValueOnce(new Error("policy unavailable"));
    const withoutPolicy = renderToStaticMarkup(await PromotionsPage());
    expect(withoutPolicy).toContain("Current welcome-offer terms are unavailable");
    expect(withoutPolicy).not.toContain("R5.00");
    mock.offersOpen.mockReturnValue(false);
    expect(renderToStaticMarkup(await PromotionsPage())).toContain("New promotions are currently unavailable");
  });

  it("passes the selected store to business authorization and connects the owner panel", async () => {
    const html = renderToStaticMarkup(await StoreReferralsPage({ searchParams: Promise.resolve({ storeId: "store-own" }) }));
    expect(mock.requireBusinessPage).toHaveBeenCalledWith("/store/referrals", "store-own");
    expect(html).toContain("Owned storefront");
    expect(html).toContain("Loading your referral details");
    expect(html).toContain("R8.00");
  });

  it.each([{ owner: false, status: "ACTIVE" }, { owner: true, status: "PENDING" }])(
    "does not expose a store referral panel to an ineligible account (%j)", async ({ owner, status }) => {
      mock.requireBusinessPage.mockResolvedValueOnce({ owner, store: { id: "store-own", name: "Owned storefront", status } });
      const html = renderToStaticMarkup(await StoreReferralsPage({}));
      expect(html).toContain("Only the owner of an active store");
      expect(html).not.toContain("Loading your referral details");
    },
  );
});
