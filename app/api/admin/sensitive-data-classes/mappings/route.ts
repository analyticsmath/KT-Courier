import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { badRequest, created, unprocessable } from "@/lib/api/response";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { mapSensitiveResource, SensitiveDataPolicyError } from "@/lib/privacy/sensitive-data.service";

const schema = z.object({ resourceType: z.string().trim().min(2).max(80), resourceField: z.string().trim().max(80).optional(), sensitiveDataClassId: z.string().cuid(), purpose: z.string().trim().min(2).max(80) }).strict();
export async function POST(request: NextRequest) {
  const origin = await enforceSameOriginRequest(request); if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.SENSITIVE_DATA_POLICY_MANAGE, { request });
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return unprocessable("Resource mapping validation failed.");
  try { return created({ data: await mapSensitiveResource({ actorUserId: auth.user.id, ...parsed.data }) }); }
  catch (error) { return badRequest(error instanceof SensitiveDataPolicyError ? error.code : "SENSITIVE_RESOURCE_MAPPING_FAILED"); }
}
