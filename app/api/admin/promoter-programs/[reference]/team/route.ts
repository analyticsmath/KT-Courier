import type { NextRequest } from "next/server";
import { z } from "zod";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { prisma } from "@/lib/db/prisma";
import { requirePromoterAdmin } from "@/lib/promoters/admin-api-policy";
import { isRouteResponse, operationSchema, parsePromoterCommand, promoterJson, referenceSchema } from "@/lib/promoters/route-support";
import { PromoterError } from "@/lib/promoters/errors";
import { PromoterTeamQualificationService } from "@/lib/promoters/team-qualification.service";

const path = "/api/admin/promoter-programs/[reference]/team";
const command = z.object({ operationId: operationSchema, parentReference: referenceSchema, childReference: referenceSchema }).strict();
const activeVersion = (reference: string) => prisma.promoterProgramVersion.findFirst({
  where: { program: { publicReference: reference, status: "ACTIVE" }, status: "ACTIVE", startsAt: { lte: new Date() }, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] },
  select: { id: true, publicReference: true },
  orderBy: { versionNumber: "desc" },
});

export async function GET(request: NextRequest, context: { params: Promise<{ reference: string }> }) {
  const auth = await requirePromoterAdmin(request, PERMISSIONS.PROMOTER_PROGRAMS_REVIEW, path);
  if ("response" in auth) return auth.response;
  const version = await activeVersion((await context.params).reference);
  if (!version) return promoterJson({ error: "No effective active programme version." }, 404);
  const after = request.nextUrl.searchParams.get("after") ?? "";
  if (after && !referenceSchema.safeParse(after).success) return promoterJson({ error: "Invalid page reference." }, 422);
  const edges = await prisma.promoterTeamEdge.findMany({
    where: { programVersionId: version.id, effectiveUntil: null, effectiveFrom: { lte: new Date() }, ...(after ? { publicReference: { gt: after } } : {}) },
    orderBy: { publicReference: "asc" }, take: 101,
    select: { publicReference: true, effectiveFrom: true, parent: { select: { publicReference: true, displayName: true } }, child: { select: { publicReference: true, displayName: true } } },
  });
  return promoterJson({ edges: edges.slice(0, 100), next: edges.length > 100 ? edges[99].publicReference : null, versionReference: version.publicReference });
}

export async function POST(request: NextRequest, context: { params: Promise<{ reference: string }> }) {
  const auth = await requirePromoterAdmin(request, PERMISSIONS.PROMOTER_PROGRAMS_MANAGE, path, true);
  if ("response" in auth) return auth.response;
  const value = await parsePromoterCommand(request, command);
  if (isRouteResponse(value)) return value;
  const version = await activeVersion((await context.params).reference);
  if (!version) return promoterJson({ error: "No effective active programme version." }, 404);
  const [parent, child] = await Promise.all([value.parentReference, value.childReference].map(publicReference =>
    prisma.promoterAccount.findFirst({
      where: { publicReference, status: "ACTIVE", enrollments: { some: { programVersionId: version.id, status: "ACTIVE" } } },
      select: { id: true },
    }),
  ));
  if (!parent || !child || parent.id === child.id) return promoterJson({ error: "Choose two different active promoters enrolled in this programme." }, 422);
  try {
    const edge = await new PromoterTeamQualificationService(prisma).reparent({ operationId: value.operationId, actorUserId: auth.user.id, programVersionId: version.id, parentPromoterAccountId: parent.id, childPromoterAccountId: child.id });
    return promoterJson({ edge: { publicReference: edge.publicReference } }, 201);
  } catch (error) {
    return promoterJson({ error: error instanceof PromoterError ? error.message : "Team assignment could not be recorded. Check for a cycle, refresh and retry." }, 422);
  }
}
