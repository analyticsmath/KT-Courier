import type { NextRequest } from "next/server";
import { enforceSubscriptionMutation, requireSubscriptionCustomer } from "@/lib/subscriptions/api-policy";
import { planChangeResponse } from "@/lib/subscriptions/plan-change-route";
type Context = { params: Promise<{ reference: string }> };
export async function GET(request: NextRequest, context: Context) {
  const auth = await requireSubscriptionCustomer(request);
  if (auth.response) return auth.response;
  return planChangeResponse(request, (await context.params).reference, auth.user.id, "CUSTOMER");
}
export async function POST(request: NextRequest, context: Context) {
  const limited = await enforceSubscriptionMutation(request);
  if (limited) return limited;
  const auth = await requireSubscriptionCustomer(request);
  if (auth.response) return auth.response;
  return planChangeResponse(request, (await context.params).reference, auth.user.id, "CUSTOMER");
}
