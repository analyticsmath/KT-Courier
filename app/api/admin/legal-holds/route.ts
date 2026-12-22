import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { badRequest, ok, serviceUnavailable, unprocessable } from "@/lib/api/response";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { createGovernedRetentionHold, GovernedHoldError, HOLD_SUBJECT_TYPES, listGovernedRetentionHolds } from "@/lib/retention/governed-hold.service";

const schema = z.object({
  subjectType: z.enum(HOLD_SUBJECT_TYPES),
  subjectReference: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/),
  reasonCode: z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,79}$/),
}).strict();

export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.LEGAL_HOLDS_READ, { request });
  if (auth.response) return auth.response;
  try { return ok({ data: await listGovernedRetentionHolds() }); }
  catch { return serviceUnavailable("Legal holds could not be loaded."); }
}
export async function POST(request: NextRequest) {
  const origin = await enforceSameOriginRequest(request);
  if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.LEGAL_HOLDS_MANAGE, { request });
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return unprocessable("Select a resource type, enter its exact reference and provide a safe uppercase reason code.");
  try { return ok({ data: await createGovernedRetentionHold({ ...parsed.data, actorUserId: auth.user.id }) }); }
  catch (error) { return error instanceof GovernedHoldError ? badRequest(error.code) : serviceUnavailable("The preservation hold could not be recorded."); }
}
