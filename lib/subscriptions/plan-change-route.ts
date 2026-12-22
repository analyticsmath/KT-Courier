import type { NextRequest } from "next/server";
import { exactSubscriptionKeys, readSubscriptionJson, requiredSubscriptionOperationId, requiredSubscriptionString, subscriptionApiError, subscriptionJson } from "./api-policy";
import { SubscriptionError } from "./errors";
import { reviewSubscriptionPlanChange, scheduleSubscriptionPlanChange } from "./subscription-plan-change.service";

export async function planChangeResponse(request: NextRequest, reference: string, actorUserId: string, subjectType: "CUSTOMER" | "STORE") {
  const scope = { contractReference: reference, actorUserId, subjectType };
  try {
    if (request.method === "GET") return subscriptionJson(await reviewSubscriptionPlanChange(scope));
    const body = await readSubscriptionJson(request);
    exactSubscriptionKeys(body, ["operationId", "expectedVersion", "targetPlanReference", "fingerprint", "acknowledged"]);
    if (typeof body.expectedVersion !== "number" || body.acknowledged !== true) throw new SubscriptionError("SUBSCRIPTION_INVALID_INPUT", "Review and confirm the replacement plan.");
    return subscriptionJson(await scheduleSubscriptionPlanChange(scope, { operationId: requiredSubscriptionOperationId(body), expectedVersion: body.expectedVersion, targetPlanReference: requiredSubscriptionString(body, "targetPlanReference"), fingerprint: requiredSubscriptionString(body, "fingerprint", 64), acknowledged: true }));
  } catch (error) { return subscriptionApiError(error); }
}
