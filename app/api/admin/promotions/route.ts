import { type NextRequest, NextResponse } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { assertPromotionsProductionReady } from "@/lib/promotions/production-lock";
import { createPlatformCampaign } from "@/lib/promotions/admin-promotions.service";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";

import { listAdminPromotionRecords } from "@/lib/client-platform/promotion-authoring.service";

function errorResponse(message: string, status: number) {
  return NextResponse.json(
    { error: message },
    { status, headers: { "Cache-Control": "private, no-store, max-age=0" } },
  );
}

/**
 * List all promotion campaigns (platform + store)
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_READ, {
    request,
  });
  if (auth.response) return auth.response;

  try {
    const campaigns = await listAdminPromotionRecords(auth.user);
    return NextResponse.json(campaigns, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch {
    return errorResponse("Could not load campaigns", 500);
  }
}

/**
 * Create platform campaign
 */
export async function POST(request: NextRequest) {
  const originFailure = await enforceSameOriginRequest(request);
  if (originFailure) return originFailure;
  const auth = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_MANAGE, {
    request,
  });
  if (auth.response) return auth.response;

  try {
    const body = await request.json();
    const terms = body?.draft ?? body;
    if (Array.isArray(terms?.customerIds) && terms.customerIds.length) {
      const customerAccess = await requireAdminApiPermission(PERMISSIONS.CUSTOMERS_READ, { request });
      if (customerAccess.response) return customerAccess.response;
    }
    assertPromotionsProductionReady("CAMPAIGN_CONFIGURE");

    const campaign = await createPlatformCampaign(body, auth.user.id);
    return NextResponse.json(campaign, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch {
    return errorResponse("Could not create campaign", 422);
  }
}
