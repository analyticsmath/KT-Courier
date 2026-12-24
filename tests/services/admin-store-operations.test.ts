import { beforeEach, describe, expect, it, vi } from "vitest";
import { storeReportWindow } from "@/lib/admin/store-reporting-period";
import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  marketplaceStoreOrder: { groupBy: vi.fn(), count: vi.fn(), findMany: vi.fn() },
  $queryRaw: vi.fn(),
  catalogProduct: { count: vi.fn() },
  marketplaceProductReview: { findMany: vi.fn() },
  marketplaceStoreReview: { findMany: vi.fn() },
  paymentAttempt: { count: vi.fn(), findMany: vi.fn() },
  store: { count: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: mocks }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: mocks.hasPermission }));
import { classifyLiveStoreOrder, getStoreOperationsSnapshot, parseStoreReportingRange } from "@/lib/services/admin-store-operations.service";

const actor = { id: "admin", role: "ADMIN", status: "ACTIVE" } as const;
describe("admin store operations are rooted in canonical LIVE orders and verified money", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasPermission.mockResolvedValue(true);
    mocks.marketplaceStoreOrder.groupBy
      .mockResolvedValueOnce([
        { status: "SETTLED", derivedStatus: "PREPARING", financialResolutionStatus: "UNCHANGED", _count: { _all: 4 } },
        { status: "SETTLED", derivedStatus: "DELIVERED", financialResolutionStatus: "REFUND_COMPLETED", _count: { _all: 1 } },
        { status: "CANCELLED", derivedStatus: "REJECTED_OR_CANCELLED", financialResolutionStatus: "UNCHANGED", _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([
        { storeId: "s1", _count: { _all: 3 }, _sum: { merchandiseSubtotal: new Prisma.Decimal("99.95"), modifierSubtotal: new Prisma.Decimal("1.05") } },
      ]);
    mocks.$queryRaw.mockResolvedValueOnce([
      { productReference: "item1", storeId: "s1", title: "Item One", units: 9n, sales: new Prisma.Decimal("20.50") },
    ]).mockResolvedValueOnce([
      { productReference: "item1", storeId: "s1", title: "Item One", reviewCount: 3n, rating: new Prisma.Decimal("4.5") },
    ]);
    mocks.catalogProduct.count.mockResolvedValue(12);
    mocks.marketplaceProductReview.findMany.mockResolvedValue([]);
    mocks.marketplaceStoreReview.findMany.mockResolvedValue([]);
    mocks.marketplaceStoreOrder.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    mocks.paymentAttempt.count.mockResolvedValue(2);
    mocks.store.count.mockResolvedValueOnce(10).mockResolvedValueOnce(4).mockResolvedValueOnce(6);
    mocks.store.findMany.mockResolvedValue([{ id: "s1", name: "Approved store", slug: "approved" }]);
  });
  it("keeps payment attempts separate from live order counts, ranks paid merchandise exactly", async () => {
    const result = await getStoreOperationsSnapshot(actor as never, "7_DAYS", new Date("2026-11-08T12:00:00Z"));
    expect(result.counts).toMatchObject({ PACKING: 4, REFUNDED: 1, CANCELLED: 2, DELIVERED: 0 });
    expect(result.totalStoreOrders).toBe(7);
    expect(result.failedMarketplacePaymentAttempts).toBe(2);
    expect(result.paidTopStores[0]).toMatchObject({ name: "Approved store", merchandise: "101.00", paidStoreOrders: 3 });
    expect(result.paidTopItems[0]).toMatchObject({ units: 9, sales: "20.50", storeName: "Approved store" });
    expect(result.topRatedItems[0]).toMatchObject({ rating: "4.50", reviewCount: 3, storeName: "Approved store" });
    expect(result.totalProducts).toBe(12);
    const storeQuery = mocks.marketplaceStoreOrder.groupBy.mock.calls[0][0];
    expect(storeQuery.where.operationalScope).toBe("LIVE");
    const rankings = mocks.marketplaceStoreOrder.groupBy.mock.calls[1][0];
    expect(rankings.where.marketplaceOrder.payment).toEqual({ status: "SUCCEEDED", isQaAcceptance: false });
    expect(rankings.orderBy).toEqual([
      { _count: { storeId: "desc" } },
      { _sum: { merchandiseSubtotal: "desc" } },
      { _sum: { modifierSubtotal: "desc" } },
      { storeId: "asc" },
    ]);
  });
  it("validates real calendar dates and drill-downs against the same canonical status groups", async () => {
    const now = new Date("2026-11-08T12:00:00Z");
    expect(parseStoreReportingRange("2026-02-30", "2026-11-08", now)).toBeNull();
    expect(parseStoreReportingRange("2026-11-07", "2026-11-08", now)).toEqual({ from: "2026-11-07", to: "2026-11-08" });
    mocks.marketplaceStoreOrder.findMany.mockResolvedValue([]);
    const result = await getStoreOperationsSnapshot(actor as never, "7_DAYS", now,
      { from: "2026-11-07", to: "2026-11-08" }, { bucket: "PACKING", page: "1" });
    expect(result.drilldown).toMatchObject({ bucket: "PACKING", total: 4 });
    const filter = mocks.marketplaceStoreOrder.findMany.mock.calls[0][0].where;
    expect(filter.createdAt.gte.toISOString()).toBe("2026-11-06T22:00:00.000Z");
    expect(filter.OR).toEqual([{ status: "SETTLED", derivedStatus: "PREPARING", financialResolutionStatus: "UNCHANGED" }]);
  });
  it("uses the local Monday and month boundaries, including a week spanning New Year", async () => {
    const now = new Date("2027-01-01T00:15:00+02:00");
    expect(storeReportWindow("THIS_WEEK", now).start.toISOString()).toBe("2026-12-27T22:00:00.000Z");
    expect(storeReportWindow("THIS_MONTH", now).start.toISOString()).toBe("2026-12-31T22:00:00.000Z");
    expect(storeReportWindow("THIS_WEEK", new Date("2026-11-01T22:01:00Z")).start.toISOString()).toBe("2026-11-01T22:00:00.000Z");
    mocks.store.count.mockResolvedValueOnce(3);
    mocks.catalogProduct.count.mockResolvedValueOnce(12).mockResolvedValueOnce(2);
    const snapshot = await getStoreOperationsSnapshot(actor as never, "THIS_MONTH", now);
    expect(snapshot).toMatchObject({ newStores: 3, newProducts: 2, totalProducts: 12, accountCounts: { total: 10 } });
    const createdAt = { gte: new Date("2026-12-31T22:00:00Z"), lte: now };
    expect(mocks.catalogProduct.count).toHaveBeenCalledWith({ where: { createdAt, offers: { some: { store: { isQaAcceptance: false } } } } });
    expect(mocks.store.count).toHaveBeenCalledWith({ where: { createdAt, isQaAcceptance: false } });
    expect(mocks.marketplaceStoreOrder.groupBy.mock.calls[0][0].where).toMatchObject({ createdAt, store: { isQaAcceptance: false } });
    expect(mocks.paymentAttempt.count.mock.calls[0][0].where).toMatchObject({ createdAt, payment: { isQaAcceptance: false } });
  });
  it("validates the inclusive range once and falls back for a 367-day request", () => {
    const now = new Date("2027-01-08T12:00:00Z");
    expect(parseStoreReportingRange("2026-01-01", "2027-01-01", now)).not.toBeNull();
    const range = { from: "2026-01-01", to: "2027-01-02" };
    expect(parseStoreReportingRange(range.from, range.to, now)).toBeNull();
    expect(storeReportWindow("THIS_MONTH", now, range)).toMatchObject({ custom: null, start: new Date("2026-12-31T22:00:00Z") });
    expect(storeReportWindow("THIS_MONTH", now, { from: "2026-01-01", to: "2026-01-01" }).end.toISOString()).toBe("2026-01-01T21:59:59.999Z");
  });
  it("prevents reading commercial order reports without BOTH store and order permission", async () => {
    mocks.hasPermission.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(getStoreOperationsSnapshot(actor as never, "TODAY")).rejects.toThrow(/permissions/);
    expect(mocks.marketplaceStoreOrder.groupBy).not.toHaveBeenCalled();
  });
  it("maps statuses using actual financial and fulfilment authority, not arbitrary labels", () => {
    expect(classifyLiveStoreOrder({ status: "SETTLED", derivedStatus: "DELIVERED", financialResolutionStatus: "REFUND_COMPLETED" })).toBe("REFUNDED");
    expect(classifyLiveStoreOrder({ status: "SETTLED", derivedStatus: "IN_TRANSIT", financialResolutionStatus: "UNCHANGED" })).toBe("OUT_FOR_DELIVERY");
    expect(classifyLiveStoreOrder({ status: "SETTLED", derivedStatus: "AWAITING_STORE_REVIEW", financialResolutionStatus: "UNCHANGED" })).toBe("WAITING_FOR_STORE");
  });
});
