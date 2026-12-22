import type { NextRequest } from "next/server";
import { exactSubscriptionKeys, readSubscriptionJson, requiredSubscriptionOperationId, subscriptionApiError, subscriptionJson } from "./api-policy";
import { SubscriptionError } from "./errors";
import { setSubscriptionRenewalState } from "./subscription-renewal-control.service";

export async function renewalControlResponse(request: NextRequest, reference: string, actorUserId: string, subjectType: "CUSTOMER" | "STORE", action: "PAUSE" | "RESUME") {
  try {
    const body = await readSubscriptionJson(request);
    exactSubscriptionKeys(body, ["operationId", "expectedVersion", "acknowledged"]);
    const operationId = requiredSubscriptionOperationId(body);
    if (typeof body.expectedVersion !== "number" || body.acknowledged !== true) throw new SubscriptionError("SUBSCRIPTION_INVALID_INPUT", "Confirm the membership change first.");
    return subscriptionJson(await setSubscriptionRenewalState({ contractReference: reference, actorUserId, subjectType, action, expectedVersion: body.expectedVersion, operationId, acknowledged: true }));
  } catch (error) { return subscriptionApiError(error); }
}
