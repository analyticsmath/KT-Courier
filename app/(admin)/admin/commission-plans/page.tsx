import { getActiveBusinessModules } from "@/lib/commercial/configuration.service";
import { ModuleCommercialPolicySchema } from "@/lib/commercial/module-price-policy";
import Link from "next/link";

import { planDate, planLabel, planScope } from "@/components/admin/commission-display";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { canSignCommissionDraft } from "@/lib/commissions/owner-activation";
import { CommissionPlanDraftForm } from "@/components/admin/CommissionPlanDraftForm";
import { OwnerCommissionDefaultPreparation } from "@/components/admin/OwnerCommissionDefaultPreparation";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { listCommissionPlans } from "@/lib/services/commission-plan-query.service";
import { prisma } from "@/lib/db/prisma";
import { QaSettlementRecoveryPanel } from "@/components/admin/QaSettlementRecoveryPanel";
import { listAllQaSettlementRecoveries } from "@/lib/qa-acceptance/settlement-recovery";
import { diagnoseDriverSettlementReadiness } from "@/lib/services/driver-settlement-producer.service";

export default async function CommissionPlansPage({ searchParams }: { searchParams: Promise<{ storeId?: string; page?: string; view?: string; status?: string }> }) {
  await requireAdminPagePermission(PERMISSIONS.COMMISSION_PLANS_READ);
  const user = await getCurrentUser();
  const { storeId: requestedStoreId, page: rawPage, view, status: filter } = await searchParams;
  if (view === "qa-recovery") return <Recovery />;
  const page = /^[1-9]\d{0,5}$/.test(rawPage ?? "") ? Number(rawPage) : 1;
  const statuses = ["ACTIVE", "DRAFT", "UNDER_REVIEW", "APPROVED", "RETIRED", "REJECTED"] as const;
  const status = statuses.find(value => value === filter);
  const [canManage, canReadStores] = await Promise.all([
    user ? hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_MANAGE }) : Promise.resolve(false),
    user && hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.STORES_READ }),
  ]);
  const edit = canManage && (view === "draft" || Boolean(requestedStoreId));
  const modules = edit ? await getActiveBusinessModules() : [];
  const moduleRates = modules.flatMap(entry => {
    const rate = ModuleCommercialPolicySchema.safeParse(entry.commercialPolicy).data?.sellerCommissionBps;
    return rate && entry.kind !== "COURIER"
      ? [{ id: entry.id, name: entry.displayName, updatedAt: entry.updatedAt, bps: rate }] : [];
  });
  const stores = edit ? await prisma.store.findMany({ where: { status: { in: ["PENDING", "ACTIVE"] } }, select: { id: true, name: true, status: true }, orderBy: [{ name: "asc" }, { id: "asc" }] }) : [];
  const selectedStoreId = requestedStoreId && stores.some(store => store.id === requestedStoreId) ? requestedStoreId : undefined;
  if (canManage && (selectedStoreId || view === "draft")) {
    return <div className="commission-page cp-editor">
      <Link href="/admin/commission-plans">← Commission plans</Link>
      <ProtectedPageHeader title="New commission plan" />
      <CommissionPlanDraftForm canActivate={!!user && await canSignCommissionDraft(user)} key={selectedStoreId} moduleRates={moduleRates} stores={stores} selectedStoreId={selectedStoreId} />
      <OwnerCommissionDefaultPreparation />
    </div>;
  }

  const plans = await listCommissionPlans({ page, pageSize: 50, status });
  const storeIds = plans.data.flatMap(plan => plan.scopeKey.startsWith("STORE:") ? [plan.scopeKey.slice(6)] : []);
  const names = (canReadStores || canManage) && storeIds.length
    ? await prisma.store.findMany({ where: { id: { in: storeIds }, ...(!canReadStores ? { status: { in: ["PENDING", "ACTIVE"] } } : {}) }, select: { id: true, name: true } }) : [];
  const byId = new Map(names.map(store => [store.id, store.name]));
  const pageHref = (number: number) => ({ pathname: "/admin/commission-plans", query: { page: number, status } });
  return <div className="commission-page" id="plans">
    <ProtectedPageHeader title="Commission Plans" actions={canManage &&
      <Link className="cp-primary" href="/admin/commission-plans?view=draft">New plan</Link>} />
    <nav className="cp-filter" aria-label="Filter plans by status">
      <Link href="/admin/commission-plans" aria-current={!status ? "page" : undefined}>All plans</Link>
      {statuses.map(value => <Link key={value} href={`/admin/commission-plans?status=${value}`}
        aria-current={status === value ? "page" : undefined}>{planLabel(value)}</Link>)}
    </nav>
    <section aria-label="Commission plans">
      {plans.data.length ? <table className="cp-register" aria-label="Commission plans">
        <thead><tr>
          <th scope="col">Plan and reference</th><th scope="col">Status</th>
          <th scope="col">Rate</th><th scope="col">Effective from (SAST)</th><th scope="col">Until (SAST)</th>
        </tr></thead>
        <tbody>{plans.data.map(plan => {
          const rule = plan.rules.length === 1 ? plan.rules[0] : null;
          const rate = !rule ? plan.rules.length + " rules" : rule.rateBasisPoints != null
            ? (rule.rateBasisPoints / 100).toFixed(2) + "%" : "R" + rule.fixedAmount;
          return <tr key={plan.id}>
            <th scope="row">
              <Link prefetch={false} href={`/admin/commission-plans/${plan.id}`}>
                <span className="cp-name">{planScope(plan.scopeKey, byId)}</span>
                <span className="cp-ref">{plan.publicReference} · v{plan.versionNumber}</span>
              </Link>
            </th>
            <td data-state={plan.status}>{planLabel(plan.status)}</td>
            <td>{rate}<small>{planLabel(plan.basisType)}</small></td>
            <td data-label="From">{planDate(plan.effectiveFrom)}</td>
            <td data-label="Until">{plan.effectiveUntil ? planDate(plan.effectiveUntil) : "No end date"}</td>
          </tr>;
        })}</tbody>
      </table> : <p className="cp-empty">No {status ? planLabel(status).toLowerCase() + " " : ""}plans to show.</p>}
      {plans.pagination.totalPages > 1 || page > 1 ? <nav className="cp-footer" aria-label="Commission plan pages">
        {page > 1 && <Link href={pageHref(page - 1)}>Previous</Link>}
        <span>Page {page} of {plans.pagination.totalPages}</span>
        {page < plans.pagination.totalPages && <Link href={pageHref(page + 1)}>Next</Link>}
      </nav> : null}
    </section>
  </div>;
}

async function Recovery() {
  const user = await requireAdminPagePermission(PERMISSIONS.FINANCE_READ);
  const [canManage, canApprove, qaDeliveredOrders, qaPlans, qaRecoveries] = await Promise.all([
    user ? hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_MANAGE }) : Promise.resolve(false),
    user ? hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_APPROVE }) : Promise.resolve(false),
    prisma.order.findMany({
      where: { isQaAcceptance: true, status: { in: ["DELIVERED", "COMPLETED"] } },
      orderBy: [{ createdAt: "desc" }],
      take: 25,
      select: { id: true, orderNumber: true, priceEstimate: true, pricingQuote: { select: { total: true } } },
    }),
    prisma.commissionPlan.findMany({
      where: { subjectType: "COURIER_ORDER", scopeKey: { in: ["GLOBAL:COURIER_ORDER", "QA:COURIER_ORDER"] }, status: "ACTIVE" },
      select: { publicReference: true, scopeKey: true, versionNumber: true },
    }),
    listAllQaSettlementRecoveries(),
  ]);
  const recoveryByOrder = new Map(qaRecoveries.map((r) => [r.orderId, r]));
  const qaRecoveryItems = await Promise.all(
        qaDeliveredOrders.map(async (ord) => {
          const amount = ord.pricingQuote?.total ?? ord.priceEstimate;
          return {
            orderId: ord.id,
            orderNumber: ord.orderNumber,
            totalAmountZar: amount ? amount.toFixed(2) : "0.00",
            diagnostic: await diagnoseDriverSettlementReadiness(ord.id).catch(() => null),
            recovery: recoveryByOrder.get(ord.id) ?? null,
          };
        }),
      );
  return <div className="space-y-5">
    <Link className="text-kt-blue underline" href="/admin/qa-acceptance">QA acceptance</Link>
    <QaSettlementRecoveryPanel initialItems={qaRecoveryItems} initialPlans={qaPlans} canManage={canManage} canApprove={canApprove} />
  </div>;
}
