import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { badRequest, created, ok, serviceUnavailable, unprocessable } from "@/lib/api/response";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { listSensitiveDataClasses, registerSensitiveDataClass, SENSITIVE_DATA_CODES, SensitiveDataPolicyError } from "@/lib/privacy/sensitive-data.service";
import { RETENTION_DATA_CLASSES } from "@/lib/retention/privacy-retention.service";

const schema = z.object({
  code: z.enum(SENSITIVE_DATA_CODES), classificationLevel: z.string().trim().min(2).max(40),
  storageRequirement: z.enum(["PRIVATE_MEDIA", "DATABASE_RESTRICTED", "REDACTED_LOG_ONLY"]),
  loggingRule: z.string().trim().min(2).max(80), retentionDataClass: z.enum(RETENTION_DATA_CLASSES).optional(),
  accessAuditRequired: z.boolean().optional(), exportable: z.boolean().optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
  governanceMetadata: z.record(z.string(), z.string().max(160)).optional(),
  allowedPurposes: z.array(z.string().trim().min(2).max(80)).min(1).max(20),
}).strict();
export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.SENSITIVE_DATA_POLICY_READ, { request });
  if (auth.response) return auth.response;
  try { return ok({ data: await listSensitiveDataClasses() }); }
  catch { return serviceUnavailable("Sensitive-data policy records could not be loaded."); }
}
export async function POST(request: NextRequest) {
  const origin = await enforceSameOriginRequest(request); if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.SENSITIVE_DATA_POLICY_MANAGE, { request });
  if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return unprocessable("Sensitive data class validation failed.");
  try { const result = await registerSensitiveDataClass({ actorUserId: auth.user.id, ...parsed.data }); return created({ data: { id: result.id, code: result.code, status: result.status, updatedAt: result.updatedAt } }); }
  catch (error) { return badRequest(error instanceof SensitiveDataPolicyError ? error.code : "SENSITIVE_POLICY_SAVE_FAILED"); }
}
