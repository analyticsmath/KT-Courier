import { describe,expect,it } from "vitest";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
describe("explicit per-tab business workspace navigation",()=>{
  it("preserves existing query and fragment while applying an explicit store",()=>{
    expect(scopeStoreHref("/store/catalog/products?status=DRAFT#list","shop-a")).toBe("/store/catalog/products?status=DRAFT&storeId=shop-a#list");
    expect(scopeStoreHref("/api/store/expenses?from=2026-12-01&to=2026-12-23","shop-b")).toBe("/api/store/expenses?from=2026-12-01&to=2026-12-23&storeId=shop-b");
    expect(scopeStoreHref("/store/workspace?storeId=old","shop-a")).toBe("/store/workspace?storeId=shop-a");
  });
  it("does not attach business context to unrelated URLs",()=>{
    for(const href of ["/shop","/stores/shop","/account","https://external.test/store","//external.test/store"])expect(scopeStoreHref(href,"shop-a")).toBe(href);
  });
});
