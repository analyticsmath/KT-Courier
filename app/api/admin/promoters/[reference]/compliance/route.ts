import type { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { requirePromoterAdmin } from "@/lib/promoters/admin-api-policy";
import { parsePromoterCommand, isRouteResponse, operationSchema } from "@/lib/promoters/route-support";
import { resolvePromoterProductionComposition } from "@/lib/promoters/composition-root";
const schema = z.object({ operationId: operationSchema, identityStatus: z.enum(["PENDING", "VERIFIED"]), taxProfileStatus: z.enum(["PENDING", "READY"]), payoutReadinessStatus: z.enum(["PENDING", "READY"]), evidenceReference: z.string().regex(/^[A-Za-z0-9._:-]{6,160}$/) }).strict();
export async function POST(request: NextRequest, context: { params: Promise<{ reference: string }> }) {
  const auth = await requirePromoterAdmin(request, PERMISSIONS.PROMOTERS_REVIEW, "/api/admin/promoters/[reference]/compliance", true);
  if ("response" in auth) return auth.response;
  const body = await parsePromoterCommand(request, schema); if (isRouteResponse(body)) return body;
  const account = await prisma.promoterAccount.findUnique({ where: { publicReference: (await context.params).reference } });
  if (!account) return Response.json({ error: "Promoter account not found." }, { status: 404 });
  const root = await resolvePromoterProductionComposition();
  if (root.status !== "READY") return Response.json({ error: "Promoters are not active." }, { status: 503 });
  try {
    const row = await root.services.lifecycle.updatePromoterCompliance({ ...body, actorUserId: auth.user.id, promoterAccountId: account.id });
    return Response.json({ identityStatus: row.identityStatus, taxProfileStatus: row.taxProfileStatus, payoutReadinessStatus: row.payoutReadinessStatus });
  } catch { return Response.json({ error: "Compliance review was rejected." }, { status: 422 }); }
}
