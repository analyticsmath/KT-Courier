import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { badRequest, ok, serviceUnavailable, unprocessable } from "@/lib/api/response";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { GovernedHoldError, releaseGovernedRetentionHold } from "@/lib/retention/governed-hold.service";

const schema = z.object({ expectedUpdatedAt: z.string().datetime(), releaseReference: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/), confirmRelease: z.literal(true) }).strict();
export async function POST(request: NextRequest, { params }: { params: Promise<{ subjectType: string; subjectReference: string }> }) {
  const origin = await enforceSameOriginRequest(request);
  if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.LEGAL_HOLDS_MANAGE, { request });
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return unprocessable("Confirm the current hold and its authorized release decision reference.");
  try { return ok({ data: await releaseGovernedRetentionHold({ ...(await params), actorUserId: auth.user.id, expectedUpdatedAt: new Date(parsed.data.expectedUpdatedAt), releaseReference: parsed.data.releaseReference }) }); }
  catch (error) { return error instanceof GovernedHoldError ? badRequest(error.code) : serviceUnavailable("The preservation hold could not be released."); }
}
