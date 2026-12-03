import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { noStoreJson, readBoundedPaymentJsonRequest } from "@/lib/payments/customer-api-policy";
import {
  CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS,
  CONTROLLED_ACCEPTANCE_MAX_DURATION_MINUTES,
  CONTROLLED_ACCEPTANCE_MAX_ORDERS,
  ControlledAcceptanceError,
  approveControlledAcceptanceWindow,
  getControlledAcceptanceStatus,
  requestControlledAcceptanceWindow,
  revokeControlledAcceptanceWindow,
} from "@/lib/payments/controlled-acceptance.service";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { checkIpRateLimit, RATE_LIMITS } from "@/lib/security/rate-limit";

const ActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("REQUEST"),
    operationId: z.string().trim().min(4).max(120),
    requestReason: z.string().trim().min(10).max(500),
    allowedUserIds: z.array(z.string().trim().min(2).max(128)).min(1).max(10),
    allowedStoreIds: z.array(z.string().trim().min(2).max(128)).max(10).optional(),
    maxAmountCents: z.number().int().min(100).max(CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS),
    maxOrders: z.number().int().min(1).max(CONTROLLED_ACCEPTANCE_MAX_ORDERS),
    durationMinutes: z.number().int().min(5).max(CONTROLLED_ACCEPTANCE_MAX_DURATION_MINUTES).optional(),
    releaseSha: z.string().trim().regex(/^[a-f0-9]{40}$/i).optional(),
  }).strict(),
  z.object({
    action: z.literal("APPROVE"),
    operationId: z.string().trim().min(4).max(120),
    windowId: z.string().trim().min(6).max(80),
  }).strict(),
  z.object({
    action: z.literal("REVOKE"),
    operationId: z.string().trim().min(4).max(120),
    windowId: z.string().trim().min(6).max(80).optional(),
    revokeReason: z.string().trim().max(300).optional(),
  }).strict(),
]);

function controlledError(error: unknown) {
  if (error instanceof ControlledAcceptanceError) {
    return noStoreJson({ error: error.message, code: error.code }, error.status);
  }
  return noStoreJson({ error: "Controlled acceptance operation failed.", code: "CONTROLLED_ACCEPTANCE_ERROR" }, 503);
}

export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.SYSTEM_READINESS_MANAGE, { request });
  if (auth.response) return auth.response;
  const rate = await checkIpRateLimit(request, "controlled-acceptance-read:" + auth.user.id, RATE_LIMITS.PAYMENT_STATUS);
  if (!rate.ok) return noStoreJson({ error: "Too many status requests." }, 429);

  const status = await getControlledAcceptanceStatus();
  return noStoreJson(status);
}

export async function POST(request: NextRequest) {
  const originFailure = await enforceSameOriginRequest(request, { path: "/api/admin/payment-providers/controlled-acceptance" });
  if (originFailure) return originFailure;
  const auth = await requireAdminApiPermission(PERMISSIONS.SYSTEM_READINESS_MANAGE, { request });
  if (auth.response) return auth.response;
  const rate = await checkIpRateLimit(request, "controlled-acceptance-write:" + auth.user.id, { max: 20, windowMs: 60 * 60 * 1000 });
  if (!rate.ok) return noStoreJson({ error: "Controlled acceptance mutation rate limit reached." }, 429);

  const payload = await readBoundedPaymentJsonRequest(request);
  if ("response" in payload) return payload.response;
  const parsed = ActionSchema.safeParse(payload.body);
  if (!parsed.success) {
    return noStoreJson(
      {
        error: "Invalid controlled acceptance command.",
        code: "CONTROLLED_ACCEPTANCE_INVALID_INPUT",
      },
      422,
    );
  }

  try {
    const cmd = parsed.data;
    if (cmd.action === "REQUEST") {
      const window = await requestControlledAcceptanceWindow({
        actorUserId: auth.user.id,
        operationId: cmd.operationId,
        requestReason: cmd.requestReason,
        allowedUserIds: cmd.allowedUserIds,
        allowedStoreIds: cmd.allowedStoreIds,
        maxAmountCents: cmd.maxAmountCents,
        maxOrders: cmd.maxOrders,
        durationMinutes: cmd.durationMinutes,
        releaseSha: cmd.releaseSha,
      });
      return noStoreJson({ window }, 201);
    }
    if (cmd.action === "APPROVE") {
      const window = await approveControlledAcceptanceWindow({
        actorUserId: auth.user.id,
        operationId: cmd.operationId,
        windowId: cmd.windowId,
      });
      return noStoreJson({ window });
    }
    const window = await revokeControlledAcceptanceWindow({
      actorUserId: auth.user.id,
      operationId: cmd.operationId,
      windowId: cmd.windowId,
      revokeReason: cmd.revokeReason,
    });
    return noStoreJson({ window });
  } catch (error) {
    return controlledError(error);
  }
}
