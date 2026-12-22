import { requireBusinessApi } from "@/lib/client-platform/business-auth";
import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getStoreForUser } from "@/lib/auth/store-context";

import { ok, unauthorized, forbidden, unprocessable } from "@/lib/api/response";
import { assertPromotionsProductionReady } from "@/lib/promotions/production-lock";
import { endStoreCampaign } from "@/lib/promotions/store-promotions.service";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";

/**
 * End active/paused store campaign
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ reference: string }> },
) {
  const originFailure = await enforceSameOriginRequest(request);
  if (originFailure) return originFailure;
  const workspaceDenied = await requireBusinessApi(
    "/api/store/promotions/[reference]/end",
  );
  if (workspaceDenied) return workspaceDenied;
  const session = await getCurrentUser();
  if (!session) return unauthorized();

  const store = await getStoreForUser(session.id, undefined, "marketing.promotions");
  if (!store) return forbidden("No store found for this account.");

  try {
    const params = await context.params;
    assertPromotionsProductionReady("CAMPAIGN_UPDATE");
    const campaign = await endStoreCampaign(store.id, params.reference, session.id);
    return ok(campaign);
  } catch {
    return unprocessable("End failed");
  }
}
