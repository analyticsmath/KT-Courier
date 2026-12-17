import type { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { requirePromoterMutation, promoterJson } from "@/lib/promoters/api-policy";
import { operationSchema, parsePromoterCommand, isRouteResponse, requestHash } from "@/lib/promoters/route-support";
import { resolvePromoterProductionComposition } from "@/lib/promoters/composition-root";
const schema = z.object({ operationId: operationSchema, agreementReference: z.string().min(8).max(80), accepted: z.literal(true) }).strict();
export async function POST(request: NextRequest) {
  const auth = await requirePromoterMutation(request, PERMISSIONS.PROMOTER_PROFILE_MANAGE_OWN, "/api/promoter/agreement");
  if ("response" in auth) return auth.response;
  const body = await parsePromoterCommand(request, schema); if (isRouteResponse(body)) return body;
  const version = await prisma.promoterAgreementVersion.findFirst({ where: { publicReference: body.agreementReference, status: "ACTIVE", effectiveFrom: { lte: new Date() }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: new Date() } }] } });
  if (!version) return promoterJson({ error: "The displayed agreement is no longer current. Refresh before accepting." }, 409);
  const root = await resolvePromoterProductionComposition();
  if (root.status !== "READY") return promoterJson({ error: "Promoter operations are not active." }, 503);
  try {
    const accepted = await root.services.lifecycle.acceptPromoterAgreement({ promoterAccountId: auth.account.id, agreementVersionId: version.id, operationId: body.operationId, requestHash: requestHash({ ...body, promoterAccountId: auth.account.id }) });
    return promoterJson({ acceptedAt: accepted.acceptedAt }, 201);
  } catch { return promoterJson({ error: "Agreement acceptance was rejected." }, 422); }
}
