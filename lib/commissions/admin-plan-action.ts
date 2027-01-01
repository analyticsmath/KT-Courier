import { z } from "zod";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import type { NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { CommissionPlanActionSchema, CommissionPlanParamsSchema } from "@/lib/validation/commissions";
import { commissionApiError, commissionNoStoreJson } from "./api-policy";
import { prepareCommissionMutation } from "./admin-mutation-route";

export async function runCommissionPlanAction(request: NextRequest, params: Promise<{ id: string }>, path: string, permission: Parameters<typeof requireAdminApiPermission>[0], operation: (id: string, actorUserId: string, operationId: string, options?: { approveVersion?: number }) => Promise<unknown>) {
  const auth = await requireAdminApiPermission(permission, { request }); if (auth.response) return auth.response;
  const id = CommissionPlanParamsSchema.safeParse(await params); if (!id.success) return commissionNoStoreJson({ error: "Commission plan was not found." }, 404);
  const payload = await prepareCommissionMutation(request, auth.user.id, path, "plan"); if ("response" in payload) return payload.response;
  const schema = path.endsWith("/activate")
    ? CommissionPlanActionSchema.extend({ approveVersion: z.number().int().nonnegative().optional() })
    : CommissionPlanActionSchema;
  const parsed = schema.safeParse(payload.body); if (!parsed.success) return commissionNoStoreJson({ error: "A valid operation ID is required." }, 422);
  const version = "approveVersion" in parsed.data ? parsed.data.approveVersion : undefined;
  if (typeof version === "number" && (auth.user.role !== "SUPER_ADMIN" || !await hasPermission({
    userId: auth.user.id, role: auth.user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_REVIEW,
  }))) return commissionNoStoreJson({ error: "Super Admin review and approval access required." }, 403);
  try {
    const plan = typeof version === "number"
      ? await operation(id.data.id, auth.user.id, parsed.data.operationId, { approveVersion: version })
      : await operation(id.data.id, auth.user.id, parsed.data.operationId); return commissionNoStoreJson({ plan }); }
  catch (error) { return commissionApiError(error); }
}
