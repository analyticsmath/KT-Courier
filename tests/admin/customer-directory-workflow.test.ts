import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
const mock = vi.hoisted(() => ({ authorize: vi.fn(), permission: vi.fn(), detail: vi.fn(), summaries: vi.fn(), history: vi.fn(), leaderboard: vi.fn(), notFound: vi.fn(() => { throw new Error("NOT_FOUND"); }) }));
vi.mock("@/lib/auth/guards", () => ({ requireAdminPagePermission: mock.authorize }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: mock.permission }));
vi.mock("@/lib/services/admin-users.service", () => ({ getUserDetail: mock.detail }));
vi.mock("@/lib/services/admin-customer-directory.service", () => ({ getAdminCustomerSummariesForUserIds: mock.summaries }));
vi.mock("@/lib/services/admin-customer-history.service", () => ({
  listAdminCustomerHistory: mock.history, CUSTOMER_HISTORY_PAGE_SIZE: 25, CUSTOMER_HISTORY_MAX_PAGE: 10000,
  parseCustomerHistoryPage: (value: string) => Number(value) || 1,
}));
vi.mock("@/lib/rewards/customer-loyalty-leaderboard.service", () => ({ listCustomerLoyaltyLeaderboard: mock.leaderboard }));
vi.mock("next/navigation", () => ({ notFound: mock.notFound, useRouter: () => ({ refresh: vi.fn() }) }));
import CustomerDetailPage from "@/app/(admin)/admin/users/[id]/page";
import CustomerLoyaltyLeaderboardPage from "@/app/(admin)/admin/users/loyalty-leaderboard/page";

describe("Admin customer directory connected workflows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.authorize.mockResolvedValue({ id: "admin-a", role: "ADMIN" });
    mock.permission.mockImplementation(({ permissionKey }) => permissionKey === PERMISSIONS.CUSTOMERS_UPDATE);
    mock.detail.mockResolvedValue({ user: { role: "CUSTOMER", status: "ACTIVE", name: "Test customer", email: "test@example.com", createdAt: new Date() } });
    mock.summaries.mockResolvedValue(new Map([["customer-a", {
      parcelOrderCount: 2, marketplaceOrderCount: 1, parcelPaidSpendZar: "10.00", marketplacePaidSpendZar: "20.00",
      totalPaidSpendZar: "30.00", totalBookedValueZar: "30.00", providerPaidZar: "20.00", walletPaidZar: "5.00", cashCollectedZar: "5.00", refundedZar: "3.00", netSpendZar: "27.00", fundingEvidenceIssues: 0, walletAvailableZar: "5.00", loyaltyAvailablePoints: 30,
      loyaltyDebtPoints: 0, referralsRewarded: 0, referralsPending: 0,
    }]]));
    mock.history.mockResolvedValue({ total: 1, paymentCount: 3, rows: [{ id: "shop-a", reference: "SHOP-A", status: "CONFIRMED", createdAt: new Date(), currency: "ZAR", amount: "20.00" }] });
    mock.leaderboard.mockResolvedValue({ data: [{ rank: 1, customerUserId: "customer-a", displayName: "Test customer", availablePoints: "30", pointsDebt: "0", lifetimeEarnedPoints: "40" }], pagination: { totalPages: 1, total: 1 } });
  });
  it("renders ranked customers with links to their protected detail pages", async () => {
    const html = renderToStaticMarkup(await CustomerLoyaltyLeaderboardPage({ searchParams: Promise.resolve({ page: "1" }) }));
    expect(mock.authorize).toHaveBeenCalledWith(PERMISSIONS.CUSTOMERS_READ);
    expect(html).toContain("Customer loyalty leaderboard");
    expect(html).toContain('/admin/users/customer-a');
    expect(html).toContain("Available points");
  });
  it("renders customer marketplace history and an authorised adjustment form", async () => {
    mock.authorize.mockResolvedValueOnce({ id: "owner-a", role: "SUPER_ADMIN" });
    const html = renderToStaticMarkup(await CustomerDetailPage({ params: Promise.resolve({ id: "customer-a" }), searchParams: Promise.resolve({ kind: "marketplace" }) }));
    expect(mock.authorize).toHaveBeenCalledWith(PERMISSIONS.CUSTOMERS_READ);
    expect(mock.history).toHaveBeenCalledWith({ customerUserId: "customer-a", kind: "marketplace", page: 1 });
    expect(html).toContain("SHOP-A");
    expect(html).toContain("Confirm points adjustment");
    expect(html).toContain("Adjust wallet");
    expect(html).toContain('href="/admin/users/customer-a/wallet-credit"');
  });
  it("does not render point mutation controls to a read-only administrator", async () => {
    // Even a delegated administrator with customers.update remains read-only for points.
    const html = renderToStaticMarkup(await CustomerDetailPage({ params: Promise.resolve({ id: "customer-a" }), searchParams: Promise.resolve({}) }));
    expect(html).not.toContain("Confirm points adjustment");
    expect(html).not.toContain("Adjust wallet");
    expect(html).not.toContain('/admin/users/customer-a/wallet-credit');
  });
  it("rejects non-customer IDs before reading customer history", async () => {
    mock.detail.mockResolvedValue({ user: { role: "STORE" } });
    await expect(CustomerDetailPage({ params: Promise.resolve({ id: "store-a" }), searchParams: Promise.resolve({}) })).rejects.toThrow("NOT_FOUND");
    expect(mock.history).not.toHaveBeenCalled();
  });
});
