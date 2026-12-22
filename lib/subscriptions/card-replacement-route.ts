import type { NextRequest } from "next/server";
import { exactSubscriptionKeys, readSubscriptionJson, requiredSubscriptionOperationId, requiredSubscriptionString, subscriptionApiError, subscriptionJson } from "./api-policy";
import { SubscriptionError } from "./errors";
import { reviewSubscriptionCardReplacement, scheduleSubscriptionCardReplacement, prepareSubscriptionCardReplacement } from "./subscription-card-replacement.service";
export async function cardReplacementResponse(request: NextRequest, reference: string, actorUserId: string, subjectType: "CUSTOMER" | "STORE") {
  const scope = {contractReference:reference, actorUserId, subjectType};
  try {
    if (request.method === "GET") return subscriptionJson(await reviewSubscriptionCardReplacement(scope));
    const body = await readSubscriptionJson(request);
    if (body.action === "PAY") { exactSubscriptionKeys(body, ["action"]); return subscriptionJson(await prepareSubscriptionCardReplacement(scope)); }
    exactSubscriptionKeys(body, ["action","operationId","expectedVersion","fingerprint","acknowledged"]);
    if (body.action !== "SCHEDULE" || typeof body.expectedVersion !== "number" || body.acknowledged !== true) throw new SubscriptionError("SUBSCRIPTION_INVALID_INPUT","Review and confirm the new card payment.");
    return subscriptionJson(await scheduleSubscriptionCardReplacement(scope,{operationId:requiredSubscriptionOperationId(body),expectedVersion:body.expectedVersion,fingerprint:requiredSubscriptionString(body,"fingerprint",64),acknowledged:true}));
  } catch(e) { return subscriptionApiError(e); }
}
