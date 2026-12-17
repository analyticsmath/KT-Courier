import type { NextRequest } from "next/server";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { requirePromoterRead, promoterJson } from "@/lib/promoters/api-policy";
import { getPromoterAssets } from "@/lib/promoter-presentation/promoter-data";

export async function GET(request: NextRequest) {
  const auth = await requirePromoterRead(PERMISSIONS.PROMOTER_ASSETS_READ, request, "/api/promoter/assets");
  if ("response" in auth) return auth.response;
  return promoterJson({ assets: await getPromoterAssets(auth.account.id) });
}
