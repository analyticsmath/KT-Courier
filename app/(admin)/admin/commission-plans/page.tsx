import { getActiveBusinessModules } from "@/lib/commercial/configuration.service";
import { ModuleCommercialPolicySchema } from "@/lib/commercial/module-price-policy";
import Link from "next/link";

import { planDate, planLabel, planScope } from "@/components/admin/commission-display";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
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

export default async function CommissionPlansPage({ searchParams }: { searchParams: Promise<{ storeId?: string; page?: string; view?: string }> }) {
  await requireAdminPagePermission(PERMISSIONS.COMMISSION_PLANS_READ);
  const user = await getCurrentUser();
  const { storeId: requestedStoreId, page: rawPage, view } = await searchParams;
  if (view === "qa-recovery") return <Recovery />;
  const page = /^[1-9]\d{0,5}$/.test(rawPage ?? "") ? Number(rawPage) : 1;
  const [plans, canManage, canReadStores] = await Promise.all([
    listCommissionPlans({ page, pageSize: 50 }),
    user ? hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_MANAGE }) : Promise.resolve(false),
    user && hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.STORES_READ }),
  ]);
  const modules = canManage ? await getActiveBusinessModules() : [];
  const moduleRates = modules.flatMap(entry => {
    const rate = ModuleCommercialPolicySchema.safeParse(entry.commercialPolicy).data?.sellerCommissionBps;
    return rate && entry.kind !== "COURIER"
      ? [{ id: entry.id, name: entry.displayName, updatedAt: entry.updatedAt, bps: rate }] : [];
  });
  const stores = canManage ? await prisma.store.findMany({ where: { status: { in: ["PENDING", "ACTIVE"] } }, select: { id: true, name: true, status: true }, orderBy: [{ name: "asc" }, { id: "asc" }] }) : [];
  const selectedStoreId = requestedStoreId && stores.some(store => store.id === requestedStoreId) ? requestedStoreId : undefined;
  const storeIds = plans.data.flatMap(plan => plan.scopeKey.startsWith("STORE:") ? [plan.scopeKey.slice(6)] : []);
  const names = canReadStores && storeIds.length
    ? await prisma.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true } }) : [];
  const byId = new Map([...stores, ...names].map(store => [store.id, store.name]));
  const pageHref = (number: number) => ({ pathname: "/admin/commission-plans", query: { page: number, storeId: selectedStoreId }, hash: "plans" });
  return <div className="commission-page">
    <ProtectedPageHeader eyebrow="Finance" title="Commission Plans" description="Set rates, review changes and manage when each plan takes effect." />
    {canManage && <>
      <CommissionPlanDraftForm key={selectedStoreId} moduleRates={moduleRates} stores={stores} selectedStoreId={selectedStoreId} />
      <OwnerCommissionDefaultPreparation />
    </>}
    <section className="cp-card" id="plans">
      <div className="cp-heading"><h2>All plans <small>({plans.pagination.total})</small></h2><p>Open a plan to see its rules and approval history. Times shown in SAST.</p></div>
      {plans.data.length ? <div aria-label="commission-plans-table" role="list">
        <div className="cp-row cp-head" aria-hidden="true"><span>Plan / reference</span><span>Status</span><span>Commission</span><span>Effective period</span></div>
        {plans.data.map(plan => {
          const rate = plan.rules.length === 1 ? plan.rules[0].rateBasisPoints : null;
          return <div role="listitem" key={plan.id}>
            <Link prefetch={false} className="cp-row" href={`/admin/commission-plans/${plan.id}`}>
              <span><strong>{planScope(plan.scopeKey, byId)}</strong><small className="cp-ref">{plan.publicReference} · v{plan.versionNumber}</small></span>
              <span className="cp-status" data-state={plan.status}>{planLabel(plan.status)}</span>
              <span><strong>{rate != null ? (rate / 100) + "%" : plan.rules.length + " rules"}</strong><small>{planLabel(plan.basisType)}</small></span>
              <span>{planDate(plan.effectiveFrom)}<small>{plan.effectiveUntil ? "Until " + planDate(plan.effectiveUntil) : "No end date"}</small></span>
              <span className="cp-arrow" aria-hidden="true">›</span>
            </Link>
          </div>;
        })}
      </div> : <p className="cp-heading">No plans on this page.</p>}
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
