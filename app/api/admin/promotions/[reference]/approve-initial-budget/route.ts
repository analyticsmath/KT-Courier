import { type NextRequest, NextResponse } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { approveInitialAdminCampaignBudget } from "@/lib/promotions/admin-promotions.service";

export async function POST(request: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  const origin = await enforceSameOriginRequest(request);
  if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_BUDGET_MANAGE, { request });
  if (auth.response) return auth.response;
  const headers = { "Cache-Control": "private, no-store, max-age=0" };
  try {
    return NextResponse.json(await approveInitialAdminCampaignBudget((await params).reference, auth.user.id), { headers });
  } catch {
    return NextResponse.json({ error: "The proposed budget requires a current campaign review and a different administrator from the submitter." }, { status: 422, headers });
  }
}
