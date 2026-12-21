import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { createCashbackDraft, listCashbackAdminRecords, transitionCashbackOffer } from "@/lib/rewards/cashback-admin.service";

const headers = { "Cache-Control": "private, no-store, max-age=0" };
const actions = z.object({ action: z.enum(["APPROVE", "ACTIVATE", "END"]), reference: z.string().min(5).max(100) }).strict();
export async function GET(request: Request) {
  const auth = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_READ, { request });
  if (auth.response) return auth.response;
  return NextResponse.json(await listCashbackAdminRecords(), { headers });
}
export async function POST(request: Request) {
  const origin = await enforceSameOriginRequest(request);
  if (origin) return origin;
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid request." }, { status: 400, headers }); }
  try {
    const action = actions.safeParse(body);
    if (action.success) {
      const { action: command, reference } = action.data;
      const permission = command === "APPROVE" ? PERMISSIONS.PROMOTIONS_APPROVE : command === "ACTIVATE" ? PERMISSIONS.PROMOTIONS_ACTIVATE : PERMISSIONS.PROMOTIONS_PAUSE;
      const auth = await requireAdminApiPermission(permission, { request });
      if (auth.response) return auth.response;
      const result = await transitionCashbackOffer(reference, command, auth.user.id);
      return NextResponse.json({ reference: result.publicReference, status: result.status }, { headers });
    }
    const auth = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_MANAGE, { request });
    if (auth.response) return auth.response;
    // A targeted campaign may disclose/affect named customers; require the
    // same customer-data permission independently of promotion authoring.
    if (body && typeof body === "object" && "customerIds" in body && Array.isArray(body.customerIds) && body.customerIds.length) {
      const customerAuth = await requireAdminApiPermission(PERMISSIONS.CUSTOMERS_READ, { request });
      if (customerAuth.response) return customerAuth.response;
    }
    const result = await createCashbackDraft(body, auth.user.id);
    return NextResponse.json({ reference: result.publicReference, status: result.status }, { headers });
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: error.issues.map(issue => issue.message).join(" ") }, { status: 422, headers });
    // Avoid leaking database or authorization-service internals.
    return NextResponse.json({ error: "Cashback request could not be applied. Check the dates, customer selection, independent approval and current commercial authorization." }, { status: 422, headers });
  }
}
