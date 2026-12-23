import { type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { badRequest, notFound, ok, unprocessable } from "@/lib/api/response";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { anonymiseVerifiedPrivacyAccount, resolveRetentionPolicy, RetentionError } from "@/lib/retention/privacy-retention.service";
import { getPrivacyRequest, transitionPrivacyRequest, PrivacyRequestError } from "@/lib/services/privacy-requests.service";
import { isGeneralPrivacyDeletionScope, PRIVACY_EXPORT_CATEGORIES } from "@/lib/privacy/request-workflow";

const schema = z
  .object({
    nextStatus: z.enum([
      "IDENTITY_VERIFICATION_REQUIRED",
      "UNDER_REVIEW",
      "APPROVED",
      "PARTIALLY_APPROVED",
      "PROCESSING",
      "COMPLETED",
      "REJECTED",
      "CANCELLED",
    ]),
    reasonCode: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{1,79}$/),
    identityVerified: z.boolean().optional(),
    operationId: z.string().regex(/^PRIVOP-[A-Z0-9-]{12,80}$/),
    confirmStatus: z.string().trim().min(2).max(32),
    closureEvidenceReference: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/).optional(),
    closureAttested: z.boolean().optional(),
    exportReview: z.object({ categories: z.array(z.enum(PRIVACY_EXPORT_CATEGORIES)).max(PRIVACY_EXPORT_CATEGORIES.length), supplementaryReference: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/).optional() }).strict().optional(),
  })
  .strict();

const accountAction = z.object({ action: z.literal("ANONYMIZE_ACCOUNT_PROFILE"), policyReference: z.string().trim().min(3).max(160), operationId: z.string().regex(/^PRIVOP-[A-Z0-9-]{12,80}$/), confirmAnonymisation: z.literal(true) }).strict();

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ reference: string }> },
) {
  const auth = await requireAdminApiPermission(PERMISSIONS.PRIVACY_REQUESTS_READ, { request });
  if (auth.response) return auth.response;

  const { reference } = await params;
  const req = await getPrivacyRequest(reference);
  if (!req) return notFound("Privacy request not found.");
  let accountRetentionPolicyReference: string | null = null;
  if (["DELETION", "DELETION_OR_ANONYMISATION"].includes(String(req.requestType)) && req.status === "PROCESSING" && isGeneralPrivacyDeletionScope(req.scope)) {
    try { accountRetentionPolicyReference = String((await resolveRetentionPolicy("ACCOUNT_PROFILE")).publicReference); }
    catch { /* no verified policy; do not expose an execution action */ }
  }
  return ok({ data: { ...req, accountRetentionPolicyReference } });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ reference: string }> },
) {
  const originFailure = await enforceSameOriginRequest(request);
  if (originFailure) return originFailure;

  const auth = await requireAdminApiPermission([PERMISSIONS.PRIVACY_REQUESTS_MANAGE, PERMISSIONS.PRIVACY_REQUESTS_RESOLVE], { request });
  if (auth.response) return auth.response;

  const body = await request.json().catch(() => null);
  const action = accountAction.safeParse(body);
  if (action.success) {
    const resolve = await requireAdminApiPermission(PERMISSIONS.PRIVACY_REQUESTS_RESOLVE, { request });
    if (resolve.response) return resolve.response;
    try {
      const reference = (await params).reference;
      const receipt = await anonymiseVerifiedPrivacyAccount({ requestReference: reference, policyReference: action.data.policyReference, actorUserId: resolve.user.id, operationId: action.data.operationId });
      return ok({ data: { status: receipt.status, reasonCode: receipt.safeReasonCode } });
    } catch (error) { return badRequest(error instanceof RetentionError ? error.code : "Account-profile review or execution failed."); }
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success || parsed.data.confirmStatus !== parsed.data.nextStatus) {
    return unprocessable("Privacy request transition confirmation is invalid.");
  }

  if (["APPROVED", "PARTIALLY_APPROVED", "REJECTED", "COMPLETED"].includes(parsed.data.nextStatus)) {
    const resolver = await requireAdminApiPermission(PERMISSIONS.PRIVACY_REQUESTS_RESOLVE, { request });
    if (resolver.response) return resolver.response;
  }
  const { reference } = await params;
  try {
    return ok({ data: await transitionPrivacyRequest({ actorUserId: auth.user.id, publicReference: reference, ...parsed.data }) });
  } catch (err) {
    return badRequest(err instanceof PrivacyRequestError ? err.code : "Privacy request transition could not be completed.");
  }
}
