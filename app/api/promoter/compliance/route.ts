/* eslint-disable @typescript-eslint/no-explicit-any */
import type { NextRequest } from "next/server"; import { PERMISSIONS } from "@/lib/auth/permission-keys"; import { requirePromoterMutation, requirePromoterRead, promoterJson, safePromoterRow } from "@/lib/promoters/api-policy";
export async function GET(request: NextRequest) { const auth = await requirePromoterRead(PERMISSIONS.PROMOTER_PROFILE_READ_OWN, request, "/api/promoter/compliance"); if ("response" in auth) return auth.response; return promoterJson({ compliance: safePromoterRow(auth.account as any) }); }
export async function PATCH(request: NextRequest) {
  const auth = await requirePromoterMutation(request, PERMISSIONS.PROMOTER_PROFILE_MANAGE_OWN, "/api/promoter/compliance");
  if ("response" in auth) return auth.response;
  return promoterJson({ error: "Identity, tax and payout readiness must be reviewed by an authorized administrator. You cannot self-verify these statuses." }, 403);
}
