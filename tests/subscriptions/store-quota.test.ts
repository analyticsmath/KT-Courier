import { describe, expect, it, vi } from "vitest";
import { lockAndCheckStoreQuota, remainingStoreQuota } from "@/lib/subscriptions/store-quota.service";
const period = { effectiveFrom: new Date("2026-12-01"), effectiveUntil: new Date("2027-01-01") };
const grant = { publicReference: "grant-1", originalQuantity: 5, ...period };
const at = new Date("2026-12-17");

function db(grants = [grant], count = 0) {
  return { $queryRaw: vi.fn().mockResolvedValue([]), subscriptionEntitlementGrant: { findMany: vi.fn().mockResolvedValue(grants) }, catalogProduct: { count: vi.fn().mockResolvedValue(count) }, marketplaceCheckoutStoreGroup: { count: vi.fn().mockResolvedValue(count) } };
}
describe("paid merchant quotas", () => {
  it("does not restrict ordinary merchants without a paid quota", async () => {
    const t = db([]);
    expect(await lockAndCheckStoreQuota(t as never, "store-1", "STORE_CATALOG_QUOTA", at)).toBe(true);
    expect(t.catalogProduct.count).not.toHaveBeenCalled();
  });
  it("counts new uploads, even if archived, and locks before reading", async () => {
    const t = db([grant], 5);
    expect(await lockAndCheckStoreQuota(t as never, "store-1", "STORE_CATALOG_QUOTA", at)).toBe(false);
    expect(t.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(t.subscriptionEntitlementGrant.findMany.mock.invocationCallOrder[0]!);
    expect(t.catalogProduct.count).toHaveBeenCalledWith({ where: { scope: "STORE_PRIVATE", sourceStoreId: "store-1", createdAt: { gte: period.effectiveFrom, lt: period.effectiveUntil } } });
    expect(t.subscriptionEntitlementGrant.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ storeId: "store-1", billingCycle: { status: "PAID" }, effectiveUntil: { gt: at } }) }));
  });
  it("retains paid/uncertain orders but restores released unpaid holds", async () => {
    const t = db([grant], 4);
    expect(await lockAndCheckStoreQuota(t as never, "store-1", "STORE_ORDER_QUOTA", at)).toBe(true);
    expect(t.marketplaceCheckoutStoreGroup.count).toHaveBeenCalledWith({ where: { storeId: "store-1", checkout: { reservations: { some: {
      createdAt: { gte: period.effectiveFrom, lt: period.effectiveUntil },
      status: { in: ["ACTIVE", "PAYMENT_PENDING_HOLD", "PAYMENT_UNCERTAIN", "CONSUMED", "RECONCILIATION_REQUIRED"] },
    } } } } });
    expect(await remainingStoreQuota(t as never, "store-1", "STORE_ORDER_QUOTA", grant)).toBe(1);
  });
  it("respects every overlapping cap; never adds them or treats missing limits as unlimited", async () => {
    const t = db([grant, { ...grant, originalQuantity: 2 }], 2);
    expect(await lockAndCheckStoreQuota(t as never, "store-1", "STORE_ORDER_QUOTA", at)).toBe(false);
    expect(await remainingStoreQuota(t as never, "store-1", "STORE_ORDER_QUOTA", { ...grant, originalQuantity: null })).toBe(0);
  });
});
