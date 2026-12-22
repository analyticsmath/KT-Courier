import { requireBusinessApi } from "@/lib/client-platform/business-auth";
import type { NextRequest } from "next/server";
import {
  enforceSubscriptionMutation,
  requireSubscriptionStoreReference,
} from "@/lib/subscriptions/api-policy";
import { renewalControlResponse } from "@/lib/subscriptions/renewal-control-route";
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ reference: string }> },
) {
  const workspaceDenied = await requireBusinessApi(
    "/api/store/subscription/[reference]/resume",
  );
  if (workspaceDenied) return workspaceDenied;
  const limited = await enforceSubscriptionMutation(request);
  if (limited) return limited;
  const { reference } = await context.params;
  const auth = await requireSubscriptionStoreReference(
    request,
    reference,
    "store_subscriptions.manage",
  );
  if (auth.response) return auth.response;
  return renewalControlResponse(request, reference, auth.user.id, "STORE", "RESUME");
}
