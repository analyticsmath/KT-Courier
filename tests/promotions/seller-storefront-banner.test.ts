import { describe, expect, it, vi } from "vitest";
import type { prisma } from "@/lib/db/prisma";
import type { Prisma } from "@prisma/client";
import { publicSellerBanner, reviewSellerBanner, sellerBannerAction, submitSellerBanner } from "@/lib/promotions/seller-storefront-banner.service";
import { assertCatalogMediaPurposeForOwner, assertCatalogMediaPurposeRole } from "@/lib/catalog/media/catalog-media-policy";
const startsAt = new Date("2099-03-01T00:00:00Z"), endsAt = new Date("2099-04-01T00:00:00Z");
const asset = { id: "asset", publicReference: "CMA-BANNER", purpose: "STORE_PROMOTIONAL_BANNER", ownerType: "STORE", ownerStoreId: "store", status: "READY", privacyInspectionPassed: true };
const initial = { id: "banner", storeId: "store", publicReference: "banner-ref", asset, store: { name: "Store", slug: "store-slug" }, altText: "Spring deals", productReference: null, placement: "STOREFRONT_HEADER", startsAt, endsAt, status: "APPROVED", version: 2, reviewedAt: new Date(), submittedByUserId: "maker", reviewReason: null };
function setup() {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{storeId:"store"}]),
    sellerStorefrontBanner: { findUnique: vi.fn().mockResolvedValue(initial), findUniqueOrThrow: vi.fn().mockResolvedValue(initial), findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue(initial), update: vi.fn().mockImplementation(async ({ data }) => ({ ...initial, ...data, version: 3 })) },
    catalogMediaAsset: { findUnique: vi.fn().mockResolvedValue(asset) },
    storefrontProductDocument: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  return { tx, db: { $transaction: (run: (t: typeof tx) => unknown) => run(tx) } as unknown as typeof prisma };
}
describe("merchant banner publication and moderation", () => {
  it("keeps independently reviewed storefront artwork out of product attachment and branding", () => {
    expect(() => assertCatalogMediaPurposeForOwner("STORE", "STORE_PROMOTIONAL_BANNER")).not.toThrow();
    expect(() => assertCatalogMediaPurposeRole("STORE_PROMOTIONAL_BANNER", "PRIMARY")).toThrow();
  });
  it("rejects cross-store artwork and arbitrary product destinations", async () => {
    const { tx, db } = setup();
    const request = { operationId: "op", assetReference: asset.publicReference, altText: "Store offer", productReference: null, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() };
    tx.sellerStorefrontBanner.findUnique.mockResolvedValue(null);
    tx.catalogMediaAsset.findUnique.mockResolvedValue({ ...asset, ownerStoreId: "foreign" });
    await expect(submitSellerBanner("store", "maker", request, db)).rejects.toMatchObject({ code: "SELLER_BANNER_UNAVAILABLE" });
    tx.catalogMediaAsset.findUnique.mockResolvedValue(asset);
    await expect(submitSellerBanner("store", "maker", {...request, productReference:"foreign-product"}, db)).rejects.toMatchObject({ code: "SELLER_BANNER_CONFLICT" });
    expect(tx.sellerStorefrontBanner.create).not.toHaveBeenCalled();
    await submitSellerBanner("store", "maker", request, db);
    expect(tx.sellerStorefrontBanner.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ storeId:"store", assetId:"asset", submittedByUserId:"maker", productReference:null }) }));
  });
  it("requires independent review and prevents overlap or another store's mutation", async () => {
    const { tx, db } = setup();
    const action = {reference:"banner-ref", expectedVersion:2, action:"ACTIVATE"} as const;
    await expect(sellerBannerAction("foreign", action, db)).rejects.toMatchObject({ code:"SELLER_BANNER_UNAVAILABLE" });
    tx.sellerStorefrontBanner.findUniqueOrThrow.mockResolvedValue({...initial, status:"SUBMITTED"});
    await expect(reviewSellerBanner("maker", {reference:"banner-ref",expectedVersion:2,action:"APPROVE",reason:"Approved"}, db)).rejects.toMatchObject({code:"SELLER_BANNER_CONFLICT"});
    tx.sellerStorefrontBanner.findFirst.mockResolvedValue({id:"overlap"});
    await expect(sellerBannerAction("store", action, db)).rejects.toMatchObject({code:"SELLER_BANNER_CONFLICT"});
    tx.sellerStorefrontBanner.findFirst.mockResolvedValue(null);
    expect(await sellerBannerAction("store", action, db)).toMatchObject({status:"ACTIVE",version:3});
    expect(tx.sellerStorefrontBanner.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({placement:"STOREFRONT_HEADER"})}));
  });
  it("returns only active in-window artwork with current public store and eligible asset", async () => {
    const { tx } = setup(), db = tx as unknown as Prisma.TransactionClient;
    tx.sellerStorefrontBanner.findFirst.mockResolvedValue({...initial,status:"ACTIVE"});
    expect(await publicSellerBanner("store-slug", db, startsAt)).toMatchObject({assetReference:asset.publicReference, href:"/shop/stores/store-slug", altText:"Spring deals"});
    expect(tx.sellerStorefrontBanner.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{storeId:"store",placement:"STOREFRONT_HEADER",status:"ACTIVE",reviewedAt:{not:null},startsAt:{lte:startsAt},endsAt:{gt:startsAt}}}));
    tx.sellerStorefrontBanner.findFirst.mockResolvedValue({...initial,status:"ACTIVE",placement:"AFTER_CATALOG"});
    expect(await publicSellerBanner("store-slug", db, startsAt, "AFTER_CATALOG")).toMatchObject({assetReference:asset.publicReference});
    expect(tx.sellerStorefrontBanner.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({where:expect.objectContaining({placement:"AFTER_CATALOG"})}));
    tx.sellerStorefrontBanner.findFirst.mockResolvedValue({...initial,asset:{...asset,status:"ARCHIVED"}});
    expect(await publicSellerBanner("store-slug", db, startsAt)).toBeNull();
    tx.$queryRaw.mockResolvedValue([]);
    expect(await publicSellerBanner("store-slug", db, startsAt)).toBeNull();
  });
});
