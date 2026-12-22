import { requireBusinessApi } from "@/lib/client-platform/business-auth";
import type { NextRequest } from "next/server";
import {
  enforceSubscriptionMutation,
  requireSubscriptionStoreReference,
} from "@/lib/subscriptions/api-policy";
import { cardReplacementResponse } from "@/lib/subscriptions/card-replacement-route";
async function handle(
  request: NextRequest,
  context: { params: Promise<{ reference: string }> },
) {
  const workspaceDenied = await requireBusinessApi(
    "/api/store/subscription/[reference]/update-payment-authority",
  );
  if (workspaceDenied) return workspaceDenied;
  if (request.method === "POST") { const limited = await enforceSubscriptionMutation(request); if (limited) return limited; }
  const { reference } = await context.params;
  const auth = await requireSubscriptionStoreReference(
    request,
    reference,
    "store_subscriptions.billing",
  );
  if (auth.response) return auth.response;
  return cardReplacementResponse(request, reference, auth.user.id, "STORE");
}

export async function GET(request: NextRequest, context: { params: Promise<{ reference: string }> }) { return handle(request, context); }
export async function POST(request: NextRequest, context: { params: Promise<{ reference: string }> }) { return handle(request, context); }
