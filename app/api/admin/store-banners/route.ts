import type { NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { json, failure, mutation } from "@/lib/client-platform/api";
import { listSellerBanners, sellerBannerPreview, sellerBannerReviewSchema, reviewSellerBanner } from "@/lib/promotions/seller-storefront-banner.service";
export async function GET(request: NextRequest) {
  const a = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_READ, { request }); if (a.response) return a.response;
  try { const asset = request.nextUrl.searchParams.get("assetReference"); return asset ? await sellerBannerPreview(asset) : json(await listSellerBanners()); } catch(e) { return failure(e); }
}
export async function POST(request: NextRequest) {
  const a = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_APPROVE, { request }); if (a.response) return a.response;
  try { const p = await mutation(request, "seller-banner-review:" + a.user.id); if ("response" in p) return p.response; return json(await reviewSellerBanner(a.user.id, sellerBannerReviewSchema.parse(p.body))); } catch(e) { return failure(e); }
}
