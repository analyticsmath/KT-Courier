import { needsIndependentCommissionReview } from "@/lib/commissions/commission-plan-state-machine";
import Link from "next/link";
import { planDate, planLabel, planScope } from "@/components/admin/commission-display";
import { prisma } from "@/lib/db/prisma";
import { notFound } from "next/navigation";
import { AdministrationPanel } from "@/components/protected-v2/admin/AdministrationRoutePrimitives";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { CommissionPlanActions, CommissionPlanRevision } from "@/components/admin/CommissionPlanActions";
import { CommissionPlanEditor } from "@/components/admin/CommissionPlanEditor";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getCommissionPlan } from "@/lib/services/commission-plan-query.service";

export default async function CommissionPlanDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPagePermission(PERMISSIONS.COMMISSION_PLANS_READ); const plan = await getCommissionPlan((await params).id); if (!plan) notFound(); const user = await getCurrentUser(); const [canReview, canApprove] = user ? await Promise.all([hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_REVIEW }), hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_APPROVE })]) : [false, false];
  const expired = Boolean(plan.effectiveUntil && new Date(plan.effectiveUntil) <= new Date());
  const ownerDecision = user?.role === "SUPER_ADMIN" && !needsIndependentCommissionReview(plan);
  const isMaker = !ownerDecision && user?.id === plan.createdBy?.id;
  const canEdit = user && plan.status === "DRAFT" && (ownerDecision || plan.createdBy?.id === user.id) && await hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_MANAGE });
  const store = plan.scopeKey.startsWith("STORE:") && user && await hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.STORES_READ })
    ? await prisma.store.findUnique({ where: { id: plan.scopeKey.slice(6) }, select: { id: true, name: true } }) : null;
  return <div className="commission-page">
    <Link href="/admin/commission-plans#plans">← All commission plans</Link>
    <ProtectedPageHeader eyebrow="Commission policy" title={planScope(plan.scopeKey, new Map(store ? [[store.id, store.name]] : []))} description={`${plan.publicReference} · ${planLabel(plan.status)}`} />
    <AdministrationPanel><dl>
      <dt>Version</dt><dd>{plan.versionNumber}</dd><dt>Scope</dt><dd>{planScope(plan.scopeKey, new Map(store ? [[store.id, store.name]] : []))}</dd>
      <dt>Basis</dt><dd>{planLabel(plan.basisType)}</dd><dt>Effective period</dt><dd>{planDate(plan.effectiveFrom)} {plan.effectiveUntil ? "to " + planDate(plan.effectiveUntil) : "onwards"} (SAST)</dd>
      <dt>Creator</dt><dd>{plan.createdBy?.label ?? "Unknown"}</dd><dt>Approver</dt><dd>{plan.approvedBy?.label ?? "Not approved"}</dd>
    </dl></AdministrationPanel>
    <CommissionPlanRevision key={plan.id + ":" + plan.version}>
    {canEdit && <AdministrationPanel><CommissionPlanEditor key={`${plan.id}:${plan.version}`} plan={plan} canActivate={ownerDecision && canReview && canApprove} editingOtherDraft={plan.createdBy?.id !== user.id} /></AdministrationPanel>}
    <AdministrationPanel><h2 className="mb-3 text-lg font-semibold">Rules</h2>
      <div className="overflow-x-auto"><table className="w-full text-left text-sm" aria-label="commission-plan-rules">
        <thead><tr><th>Code</th><th>Allocation</th><th>Beneficiary</th><th>Method</th><th>Value</th><th>Priority</th></tr></thead>
        <tbody>{plan.rules.map((rule) => <tr key={rule.publicReference}><td>{rule.ruleCode}</td><td>{planLabel(rule.allocationType)}</td><td>{planLabel(rule.beneficiaryType)}</td><td>{planLabel(rule.calculationMethod)}</td><td>{rule.rateBasisPoints == null ? "R" + rule.fixedAmount : rule.rateBasisPoints / 100 + "%"}</td><td>{rule.priority}</td></tr>)}</tbody>
      </table></div>
    </AdministrationPanel>
    <AdministrationPanel><h2 className="mb-3 text-lg font-semibold">Lifecycle history</h2>
      <ol>{plan.history.map((entry) => <li key={entry.operationId}><strong>{planLabel(entry.toStatus)}</strong> · {entry.actorLabel}<small>{planDate(entry.createdAt)} SAST {entry.reasonCode && " · " + entry.reasonCode}</small></li>)}</ol>
    </AdministrationPanel>
    {expired && <p role="status">This plan’s effective period has ended. Approval cannot enable checkout for new orders. Check the agreed terms before preparing a replacement.</p>}
    {isMaker && plan.status === "UNDER_REVIEW" && <p>You created this plan. A different administrator must approve it.</p>}
    <AdministrationPanel><CommissionPlanActions ownerVersion={ownerDecision ? plan.version : undefined} key={plan.id + ":" + plan.version} expired={expired} id={plan.id} status={plan.status} canReview={canReview} canApprove={canApprove && !(plan.status === "UNDER_REVIEW" && isMaker)} /></AdministrationPanel>
    </CommissionPlanRevision>
    {store && <Link className="underline" href={`/admin/stores/${encodeURIComponent(store.id)}`}>Return to {store.name} setup</Link>}
  </div>;
}
