import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { storeAccess } from "@/lib/client-platform/store-access";
import { json, failure, mutation } from "@/lib/client-platform/api";
import { uploadNormalizedStoreImage } from "@/lib/client-platform/catalog-image-upload";
import { listSellerBanners, sellerBannerPreview, sellerBannerSubmitSchema, submitSellerBanner, sellerBannerActionSchema, sellerBannerAction } from "@/lib/promotions/seller-storefront-banner.service";
export async function GET(request: NextRequest) {
  const u = await getCurrentUser(); if (!u) return json({ error: "Sign in to continue." }, 401);
  try {
    const { store } = await storeAccess(u.id, "marketing.artwork");
    const asset = request.nextUrl.searchParams.get("assetReference");
    return asset ? await sellerBannerPreview(asset, store.id) : json(await listSellerBanners(store.id));
  } catch(e) { return failure(e); }
}
export async function POST(request: NextRequest) {
  const u = await getCurrentUser(); if (!u) return json({ error: "Sign in to continue." }, 401);
  try {
    const { store } = await storeAccess(u.id, "marketing.artwork");
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) return uploadNormalizedStoreImage(request, u.id, store.id, ["STORE_PROMOTIONAL_BANNER"]);
    const p = await mutation(request, "seller-banner-submit:" + u.id);
    if ("response" in p) return p.response;
    return json(await submitSellerBanner(store.id, u.id, sellerBannerSubmitSchema.parse(p.body)), 201);
  } catch(e) { return failure(e); }
}
export async function PATCH(request: NextRequest) {
  const u = await getCurrentUser(); if (!u) return json({ error: "Sign in to continue." }, 401);
  try {
    const { store } = await storeAccess(u.id, "marketing.artwork");
    const p = await mutation(request, "seller-banner-action:" + u.id); if ("response" in p) return p.response;
    return json(await sellerBannerAction(store.id, sellerBannerActionSchema.parse(p.body)));
  } catch(e) { return failure(e); }
}
