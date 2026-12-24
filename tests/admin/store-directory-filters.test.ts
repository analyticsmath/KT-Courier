import { describe, expect, it } from "vitest";
import { matchesStoreMetrics, parseStoreDirectory } from "@/lib/admin/store-directory-filters";

describe("store directory", () => {
  it("keeps first-page defaults and separates publication from account approval", () => {
    expect(parseStoreDirectory({}, "PENDING").options.status).toBe("PENDING");
    expect(parseStoreDirectory({}, "ALL").options.status).toBeUndefined();
    expect(parseStoreDirectory({ status: "LIVE" }, "ALL").options).toMatchObject({ live: true, status: "ACTIVE" });
    expect(parseStoreDirectory({ status: "ACTIVE" }, "ALL").options.live).toBe(false);
    expect(parseStoreDirectory({ status: "DRAFT" }, "ALL").options).toMatchObject({ draft: true, status: "PENDING" });
    expect(parseStoreDirectory({ status: "INCOMPLETE" }, "ALL").options).toMatchObject({ checkoutBlocked: true, status: "ACTIVE" });
    expect(parseStoreDirectory({ status: "SUSPENDED" }, "PENDING").options.status).toBe("SUSPENDED");
  });
  it("round trips a search and zero bounds without carrying stale pages or unknown fields", () => {
    const search = "A&B + Co";
    const { fields, options } = parseStoreDirectory({
      search: " " + search + " ", minProducts: "1", maxOrders: "0", rating: "unrated", page: "4", other: "abc",
    }, "ALL");
    expect(fields).toEqual({ search, minProducts: "1", maxOrders: "0", rating: "unrated" });
    expect(parseStoreDirectory(Object.fromEntries(new URLSearchParams(fields)), "ALL").options).toEqual(options);
    expect(matchesStoreMetrics({ productCount: 1, marketplaceOrderCount: 0, sellerRatingAverage: null }, options.metrics)).toBe(true);
  });
  it("applies inclusive bounds and compares the actual average before display rounding", () => {
    const row = { productCount: 3, marketplaceOrderCount: 4, sellerRatingAverage: 3.99 };
    expect(matchesStoreMetrics(row, { minProducts: 3, maxProducts: 3, minOrders: 4, maxOrders: 4, rating: "3" })).toBe(true);
    expect(matchesStoreMetrics(row, { rating: "4" })).toBe(false);
    expect(matchesStoreMetrics(row, { rating: "unrated" })).toBe(false);
    expect(matchesStoreMetrics({ ...row, sellerRatingAverage: null }, { rating: "1" })).toBe(false);
  });
  it("discards invalid filters before creating query links or database criteria", () => {
    const { options, fields } = parseStoreDirectory({ status: "bogus", search: ["one", "two"], minOrders: "-1", maxProducts: "2147483648", minProducts: "1.2", rating: "6" }, "PENDING");
    expect(options).toMatchObject({ status: "PENDING", metrics: {} });
    expect(fields).toEqual({});
  });
});
