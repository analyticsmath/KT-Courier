import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { badRequest, ok, serviceUnavailable, unprocessable } from "@/lib/api/response";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { createRetentionPolicyVersion, listRetentionPolicyVersions, RETENTION_DATA_CLASSES, RetentionError } from "@/lib/retention/privacy-retention.service";
import { previewPrivateMediaRetention } from "@/lib/retention/privacy-retention-worker";
import { executeRetentionPolicy } from "@/lib/retention/retention-processor";
const schema = z.object({ dataClass: z.enum(RETENTION_DATA_CLASSES), action: z.enum(["DELETE", "ANONYMIZE", "PSEUDONYMIZE", "RETAIN", "ARCHIVE"]), retentionDays: z.number().int().nonnegative().max(36500).optional(), draftRationale: z.string().trim().min(20).max(512), effectiveAt: z.string().datetime().optional() }).strict();
export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.RETENTION_POLICIES_READ, { request });
  if (auth.response) return auth.response;
  const preview = new URL(request.url).searchParams.get("preview");
  try {
    if (preview === "PRIVATE_MEDIA") return ok({ preview: await previewPrivateMediaRetention(50) });
    if (preview === "LOCATION_DATA") {
      const result = await executeRetentionPolicy("PRECISE_DRIVER_LOCATIONS", "DRY_RUN", 50);
      return ok({ preview: { status: result.itemsFailed ? "PREVIEW_INCOMPLETE" : "PREVIEW_READ_ONLY", examined: result.itemsExamined, eligible: result.itemsEligible, held: result.itemsHeld, unknown: result.itemsFailed, limit: 50, note: result.safeOutcome } });
    }
    if (preview) return badRequest("This category is reviewed per individual privacy case, not a blanket sweep.");
    return ok({ data: await listRetentionPolicyVersions() });
  } catch { return serviceUnavailable("Retention evidence could not be loaded. Eligibility is unknown."); }
}
export async function POST(request: NextRequest) { const origin = await enforceSameOriginRequest(request); if (origin) return origin; const auth = await requireAdminApiPermission(PERMISSIONS.RETENTION_POLICIES_MANAGE, { request }); if (auth.response) return auth.response; const parsed = schema.safeParse(await request.json().catch(() => null)); if (!parsed.success) return unprocessable("Retention policy validation failed."); try { return ok({ data: await createRetentionPolicyVersion({ ...parsed.data, effectiveAt: parsed.data.effectiveAt ? new Date(parsed.data.effectiveAt) : undefined, actorUserId: auth.user.id }) }); } catch (error) { return badRequest(error instanceof RetentionError ? error.code : "RETENTION_POLICY_CREATE_FAILED"); } }
