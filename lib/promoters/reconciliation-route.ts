import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { requirePromoterAdmin } from "./admin-api-policy";
import { rescanPromoterReconciliationCase } from "./promoter-reconciliation.service";
import { canonicalPromoterQualification } from "./canonical-reconciliation";
import { confirmPromoterQualification } from "./qualification-earning.service";
import { recoverPromoterFinancialEvidence } from "./financial-recovery";
import { createHash } from "node:crypto";

/** No client-supplied comparison, subject, amount or success flag is accepted. */
export async function promoterRecoveryRoute(request: NextRequest, path: string, context: { params: Promise<{ reference: string }> }, operation: "rescan" | "attribution" | "qualification" | "accrual" | "release" | "reversal") {
  const auth = await requirePromoterAdmin(request, PERMISSIONS.PROMOTER_RECONCILIATION_MANAGE, path, true); if ("response" in auth) return auth.response;
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "operationId") || typeof (body as { operationId?: unknown }).operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test((body as { operationId: string }).operationId)) return Response.json({ error: "A strict operation ID is required; evidence is resolved by the server." }, { status: 422 });
  const { reference } = await context.params;
  try {
    if (operation === "rescan" || operation === "attribution") {
      const reconciliation = await rescanPromoterReconciliationCase(prisma, { reference });
      return Response.json({ reconciliation, resolved: reconciliation.status === "RESOLVED" });
    }
    const row = await prisma.promoterReconciliationCase.findUnique({ where: { publicReference: reference } });
    if (!row) return Response.json({ error: "Reconciliation case not found." }, { status: 404 });
    if (operation === "qualification" && row.qualificationId) {
      const q = await prisma.promoterQualification.findUnique({ where: { id: row.qualificationId }, include: { attribution: { include: { programVersion: true } } } });
      if (q && ["EVIDENCE_OBSERVED", "RECONCILIATION_REQUIRED"].includes(q.status) && await canonicalPromoterQualification(prisma, q, q.attribution)) {
        if (q.status === "RECONCILIATION_REQUIRED") await prisma.promoterQualification.updateMany({ where: { id: q.id, status: "RECONCILIATION_REQUIRED" }, data: { status: "EVIDENCE_OBSERVED" } });
        const operationId = `qualification-recovery:${createHash("sha256").update(q.publicReference).digest("hex")}`;
        const qualification = await confirmPromoterQualification(prisma, { qualificationId: q.id, operationId, requireCanonicalEvidence: true });
        if (qualification.status === "QUALIFIED_HELD") await rescanPromoterReconciliationCase(prisma, { reference });
        return Response.json({ recovery: { qualificationReference: qualification.publicReference, status: qualification.status } });
      }
    }
    if (operation === "accrual" || operation === "release" || operation === "reversal") {
      const linked = row.earningId ? await prisma.promoterEarning.findUnique({ where: { id: row.earningId } }) : null;
      if (linked?.supplementalQualificationId) {
        const expected = operation === "accrual" ? "ACCRUED_HELD" : operation === "release" ? "PAYABLE" : "REVERSED";
        if (linked.status !== expected) await (await import("./revenue-funding.service")).processPromoterRevenueQualification(linked.supplementalQualificationId, operation, { earningId: linked.id });
        const earning = await prisma.promoterEarning.findUnique({ where: { id: linked.id } });
        return earning?.status === expected ? Response.json({ recovery: { earningReference: earning.publicReference, status: earning.status } }) : Response.json({ error: "The supplemental reward does not yet have canonical recovery evidence." }, { status: 409 });
      }
      const qualificationId = row.qualificationId ?? linked?.qualificationId;
      if (qualificationId) {
        const q = await prisma.promoterQualification.findUnique({ where: { id: qualificationId }, include: { earning: true, programVersion: true } });
        const plan = q ? await prisma.commissionPlan.findUnique({ where: { id: q.programVersion.commissionPlanVersionId }, select: { scopeKey: true } }) : null;
        if (q && (q.earning?.fundingLedgerJournalId || (!q.earning && plan?.scopeKey.startsWith("PROMOTER:")))) {
          const expected = operation === "accrual" ? "ACCRUED_HELD" : operation === "release" ? "PAYABLE" : "REVERSED";
          if (q.earning?.status !== expected) {
            if (operation === "accrual" && q.earning || operation === "release" && !q.earning) return Response.json({ error: "Resolve the earlier financial stage first." }, { status: 409 });
            await (await import("./revenue-funding.service")).processPromoterRevenueQualification(qualificationId, operation);
          }
          const earning = await prisma.promoterEarning.findUnique({ where: { qualificationId } });
          if (earning?.status !== expected) return Response.json({ error: "The source sale, compliance, hold or recovery evidence does not yet authorize this operation." }, { status: 409 });
          return Response.json({ recovery: { earningReference: earning.publicReference, status: earning.status } });
        }
      }
      const recovered = await recoverPromoterFinancialEvidence(reference, operation);
      return Response.json({ recovery: { earningReference: recovered.publicReference, status: recovered.status } });
    }
    return Response.json({ error: "The requested recovery cannot establish the required canonical evidence. The case remains open; review the linked source payment, settlement and commission records.", code: "CANONICAL_RECOVERY_EVIDENCE_REQUIRED" }, { status: 409 });
  } catch {
    return Response.json({ error: "Canonical reconciliation recovery was rejected." }, { status: 422 });
  }
}
