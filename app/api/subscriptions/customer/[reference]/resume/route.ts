import type { NextRequest } from "next/server";
import { enforceSubscriptionMutation, requireSubscriptionCustomer } from "@/lib/subscriptions/api-policy";
import { renewalControlResponse } from "@/lib/subscriptions/renewal-control-route";

export async function POST(request: NextRequest, context: { params: Promise<{ reference: string }> }) {
  const limited = await enforceSubscriptionMutation(request);
  if (limited) return limited;
  const auth = await requireSubscriptionCustomer(request);
  if (auth.response) return auth.response;
  const { reference } = await context.params;
  return renewalControlResponse(request, reference, auth.user.id, "CUSTOMER", "RESUME");
}
