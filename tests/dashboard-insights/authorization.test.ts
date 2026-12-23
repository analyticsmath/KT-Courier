import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), requireAdminPagePermission: vi.fn(), hasPermission: vi.fn(), count: vi.fn(), findMany: vi.fn(), dispatch: vi.fn(), exceptions: vi.fn(), groupBy: vi.fn(), storeAccess: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/guards", () => ({ requireRole: mocks.requireRole, requireAuth: mocks.requireRole, requireAdminPagePermission: mocks.requireAdminPagePermission }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: mocks.hasPermission }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { order: { count: mocks.count, findMany: mocks.findMany, groupBy: mocks.groupBy }, store: { count: mocks.count }, marketplaceStoreOrder: { count: mocks.count, findMany: mocks.findMany }, driverProfile: { groupBy: mocks.groupBy }, deliveryRegion: { findMany: mocks.findMany } } }));
vi.mock("@/lib/services/admin-dispatch.service", () => ({ getDispatchBoardData: mocks.dispatch }));
vi.mock("@/lib/services/admin-pickup-operations.service", () => ({ listPickupExceptions: mocks.exceptions }));
vi.mock("@/lib/services/admin-delivery-exceptions.service", () => ({ listDeliveryExceptions: mocks.exceptions }));

vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mocks.storeAccess }));
import { getDriverDirectoryInsights } from "@/lib/dashboard-insights/driver-directory-insights";
import { getStoreCourierInsights, getStoreCourierBreakdown, getStoreDashboardInsights } from "@/lib/dashboard-insights/store-dashboard-insights";
import { getCustomerDashboardInsights, getCustomerDashboardBreakdown } from "@/lib/dashboard-insights/customer-dashboard-insights";
import { getAdminDesk } from "@/lib/dashboard-insights/admin-desk";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getAdminDashboardInsights } from "@/lib/dashboard-insights/admin-dashboard-insights";

beforeEach(() => { vi.resetAllMocks(); mocks.count.mockResolvedValue(0); mocks.findMany.mockResolvedValue([]); mocks.groupBy.mockResolvedValue([]); });
describe("dashboard query authority", () => {
  it("scopes every customer count and selected date to the authenticated owner", async () => {
    mocks.requireRole.mockResolvedValue({ id: "owner-a", role: "CUSTOMER" });
    await getCustomerDashboardInsights("7_DAYS");
    for (const call of [...mocks.count.mock.calls, ...mocks.findMany.mock.calls]) expect(call[0].where.customerId).toBe("owner-a");
    expect(mocks.findMany.mock.calls[0][0].select).toEqual({ createdAt: true });
  });
  it("scopes customer breakdown queries strictly to authenticated user", async () => {
    mocks.requireRole.mockResolvedValue({ id: "owner-b", role: "CUSTOMER" });
    const breakdown = await getCustomerDashboardBreakdown();
    expect(breakdown.total).toBe(0);
    for (const call of mocks.count.mock.calls) expect(call[0].where.customerId).toBe("owner-b");
  });
  it("runs no queries when customer authentication fails", async () => {
    mocks.requireRole.mockRejectedValue(new Error("denied"));
    await expect(getCustomerDashboardInsights("TODAY")).rejects.toThrow("denied");
    expect(mocks.count).not.toHaveBeenCalled(); expect(mocks.findMany).not.toHaveBeenCalled();
  });
  it("does not query any domain for a dashboard-only admin", async () => {
    mocks.requireAdminPagePermission.mockResolvedValue({ id: "limited", role: "ADMIN" });
    mocks.hasPermission.mockResolvedValue(false);
    const result = await getAdminDesk("7_DAYS");
    expect(result.insight).toBeNull(); expect(result.dispatch).toBeNull(); expect(result.pendingStores).toBeNull();
    expect(mocks.count).not.toHaveBeenCalled(); expect(mocks.findMany).not.toHaveBeenCalled(); expect(mocks.dispatch).not.toHaveBeenCalled(); expect(mocks.exceptions).not.toHaveBeenCalled(); expect(mocks.groupBy).not.toHaveBeenCalled();
  });
  it("checks order access before querying admin aggregates", async () => {
    mocks.requireAdminPagePermission.mockResolvedValueOnce({ id: "limited", role: "ADMIN" }).mockRejectedValueOnce(new Error("order access denied"));
    await expect(getAdminDashboardInsights("TODAY")).rejects.toThrow("order access denied");
    expect(mocks.count).not.toHaveBeenCalled(); expect(mocks.findMany).not.toHaveBeenCalled();
  });
  it("scopes marketplace dashboard analytics to the selected authorized business, not the first owned store", async () => {
    mocks.requireRole.mockResolvedValue({ id: "owner-with-two-stores", role: "CUSTOMER" });
    mocks.storeAccess.mockResolvedValue({ store: { id: "selected-store" } });
    await getStoreDashboardInsights("7_DAYS");
    expect(mocks.storeAccess).toHaveBeenCalledWith("owner-with-two-stores", "orders");
    for (const [query] of [...mocks.count.mock.calls, ...mocks.findMany.mock.calls]) expect(query.where.storeId).toBe("selected-store");
  });
  it("scopes vendor courier analytics through the same authorized business context as its order list", async () => {
    mocks.requireRole.mockResolvedValue({ id: "employee-a", role: "STORE" });
    mocks.storeAccess.mockResolvedValue({ store: { id: "authorized-store" } });
    await getStoreCourierInsights("30_DAYS");
    expect(mocks.storeAccess).toHaveBeenCalledWith("employee-a", "orders");
    for (const call of [...mocks.count.mock.calls, ...mocks.findMany.mock.calls]) expect(call[0].where.storeId).toBe("authorized-store");
  });
  it("does not read vendor activity after business access is denied", async () => {
    mocks.requireRole.mockResolvedValue({ id: "employee-a", role: "STORE" });
    mocks.storeAccess.mockRejectedValue(new Error("denied"));
    await expect(getStoreCourierInsights("TODAY")).rejects.toThrow("denied");
    expect(mocks.count).not.toHaveBeenCalled(); expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("limits outcome and service aggregates to the selected period and permitted order domain", async () => {
    mocks.requireAdminPagePermission.mockResolvedValue({ id: "order-admin", role: "ADMIN" });
    mocks.hasPermission.mockImplementation(async ({permissionKey})=>permissionKey===PERMISSIONS.ORDERS_READ);
    await getAdminDesk("TODAY");
    expect(mocks.groupBy).toHaveBeenCalledTimes(2);
    expect(mocks.groupBy.mock.calls.map(call=>call[0].by)).toEqual([["status"],["deliveryType"]]);
    for(const [query] of mocks.groupBy.mock.calls){expect(query.where.createdAt.gte).toBeInstanceOf(Date);expect(query.where.createdAt.lt).toBeInstanceOf(Date);expect(query.where.createdAt.lt-query.where.createdAt.gte).toBeLessThanOrEqual(86400000);}
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("scopes vendor progress aggregates to its authorized store and selected period",async()=>{
    mocks.requireRole.mockResolvedValue({id:"store-user",role:"STORE"});
    mocks.storeAccess.mockResolvedValue({store:{id:"owned-store"}});
    await getStoreCourierBreakdown("7_DAYS");
    expect(mocks.storeAccess).toHaveBeenCalledWith("store-user","orders");
    expect(mocks.groupBy.mock.calls[0][0]).toMatchObject({by:["status"],where:{storeId:"owned-store",createdAt:{gte:expect.any(Date),lt:expect.any(Date)}}});
  });
  it("reads no fleet aggregates when driver directory permission is denied",async()=>{
    mocks.requireAdminPagePermission.mockRejectedValue(new Error("denied"));
    await expect(getDriverDirectoryInsights()).rejects.toThrow("denied");
    expect(mocks.groupBy).not.toHaveBeenCalled();
  });
  it("requires driver directory access before aggregating fleet state",async()=>{
    mocks.requireAdminPagePermission.mockResolvedValue({id:"admin",role:"ADMIN"});
    await getDriverDirectoryInsights();
    expect(mocks.requireAdminPagePermission).toHaveBeenCalledWith(PERMISSIONS.DRIVERS_READ);
    expect(mocks.groupBy.mock.calls.map(call=>call[0].by)).toEqual([["status"],["availability"]]);
  });

 it("requests the most recently updated attention records with stable tie breakers",async()=>{
    mocks.requireAdminPagePermission.mockResolvedValue({id:"order-admin",role:"ADMIN"});
    mocks.hasPermission.mockImplementation(async({permissionKey})=>permissionKey===PERMISSIONS.ORDERS_READ);
    await getAdminDesk("7_DAYS");
    const query=mocks.findMany.mock.calls.map(([query])=>query).find(query=>query.select?.updatedAt);
    expect(query).toMatchObject({orderBy:[{updatedAt:"desc"},{createdAt:"desc"},{id:"desc"}],take:7,select:{updatedAt:true}});
 });

});
