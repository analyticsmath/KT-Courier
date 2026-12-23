import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({
  customer: vi.fn(), paymentCount: vi.fn(), parcelCount: vi.fn(), parcelRows: vi.fn(),
  marketplaceCount: vi.fn(), marketplaceRows: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({
  prisma: { $transaction: (fn: (tx: unknown) => unknown) => fn({
    user: { findFirst: mock.customer }, payment: { count: mock.paymentCount },
    order: { count: mock.parcelCount, findMany: mock.parcelRows },
    marketplaceOrder: { count: mock.marketplaceCount, findMany: mock.marketplaceRows },
  }) },
}));
import { listAdminCustomerHistory, parseCustomerHistoryPage } from "@/lib/services/admin-customer-history.service";

describe("Bounded customer order history", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.customer.mockResolvedValue({ id: "customer-a" });
    mock.paymentCount.mockResolvedValue(5);
    mock.parcelCount.mockResolvedValue(27);
    mock.marketplaceCount.mockResolvedValue(1);
    mock.parcelRows.mockResolvedValue([{ id: "order-a", orderNumber: "KT-A", status: "DELIVERED", createdAt: new Date(), priceEstimate: null, currency: "ZAR" }]);
    mock.marketplaceRows.mockResolvedValue([{ id: "shop-a", publicReference: "SHOP-A", status: "CONFIRMED", createdAt: new Date(), grandTotal: { toFixed: () => "10.00" }, currency: "ZAR", storeOrders: [{ deliveryBridge: { courierOrder: { id: "leg-1", orderNumber: "KT-1" } } }, { deliveryBridge: { courierOrder: { id: "leg-2", orderNumber: "KT-2" } } }] }]);
  });
  it("queries only the specified customer's parcel records in bounded pages", async () => {
    const result = await listAdminCustomerHistory({ customerUserId: "customer-a", kind: "parcel", page: 2 });
    expect(mock.customer).toHaveBeenCalledWith({ where: { id: "customer-a", role: "CUSTOMER" }, select: { id: true } });
    expect(mock.parcelRows).toHaveBeenCalledWith(expect.objectContaining({ where: { customerId: "customer-a", storeId: null, isQaAcceptance: false, marketplaceStoreOrderBridge: { is: null } }, take: 25, skip: 25 }));
    expect(mock.marketplaceRows).not.toHaveBeenCalled();
    expect(result).toMatchObject({ total: 27, paymentCount: 5, rows: [{ reference: "KT-A", amount: null }] });
  });
  it("uses the separate marketplace customer owner and does not read unrelated parcel records", async () => {
    const result = await listAdminCustomerHistory({ customerUserId: "customer-a", kind: "marketplace", page: 1 });
    expect(mock.marketplaceRows).toHaveBeenCalledWith(expect.objectContaining({ where: { customerUserId: "customer-a", isQaAcceptance: false }, take: 25, skip: 0 }));
    expect(mock.parcelRows).not.toHaveBeenCalled();
    expect(result?.rows[0]).toMatchObject({ reference: "SHOP-A", amount: "10.00", linkedDeliveries: [{ id: "leg-1", reference: "KT-1" }, { id: "leg-2", reference: "KT-2" }] });
    expect(result?.total).toBe(1);
  });
  it("filters by half-open South African business dates and preserves purchase counts", async () => {
    await listAdminCustomerHistory({ customerUserId: "customer-a", kind: "marketplace", page: 1, from: "2026-12-22", to: "2026-12-22" });
    expect(mock.marketplaceRows.mock.calls[0][0].where.createdAt).toEqual({ gte: new Date("2026-12-21T22:00:00Z"), lt: new Date("2026-12-22T22:00:00Z") });
    await expect(listAdminCustomerHistory({ customerUserId: "customer-a", kind: "parcel", page: 1, from: "2026-12-23", to: "2026-12-22" })).rejects.toThrow(/range/i);
  });
  it("stops for non-customer targets and rejects unbounded page requests", async () => {
    mock.customer.mockResolvedValue(null);
    expect(await listAdminCustomerHistory({ customerUserId: "store-a", kind: "parcel", page: 1 })).toBeNull();
    expect(mock.parcelRows).not.toHaveBeenCalled();
    await expect(listAdminCustomerHistory({ customerUserId: "customer-a", kind: "parcel", page: 1e10 })).rejects.toThrow(/invalid/i);
    for (const page of ["-1", "0", "1.5", "1e2", "10001", ["2"]]) expect(parseCustomerHistoryPage(page)).toBe(1);
  });
});
