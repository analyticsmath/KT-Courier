import { ModuleActivationControl } from "@/components/admin/ModuleActivationControl";
import { Suspense } from "react";
import { MarketplaceAvailability } from "@/components/admin/MarketplaceAvailability";
import { CustomerCheckoutControls } from "@/components/admin/CustomerCheckoutControls";
import { readCheckoutControlPanel } from "@/lib/production-readiness/checkout-control.server";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getProductionReadiness } from "@/lib/production-readiness/service";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProductionAcceptanceEvidence } from "@/components/admin/ProductionAcceptanceEvidence";
import { ProductionReadinessBoard } from "@/components/admin/ProductionReadinessBoard";
import { OptionalCommercialModuleControls } from "@/components/admin/OptionalCommercialModuleControls";
import { CommercialLaunchScopeControls } from "@/components/admin/CommercialLaunchScopeControls";
import { commercialLaunchScopeLabel } from "@/lib/runtime/commercial-launch-profile";
import { listAcceptanceEvidence } from "@/lib/production-readiness/evidence";
import { listQaFunctionalAcceptanceEvidence } from "@/lib/production-readiness/qa-functional-evidence";
import { getReleaseProviderConfiguration } from "@/lib/production-readiness/release-provider-configuration.server";
import { hasPermission } from "@/lib/auth/permissions";

export const dynamic = "force-dynamic";
export default async function ProductionReadinessPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.SYSTEM_READINESS_READ);
  const [canManage, panel] = await Promise.all([
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.SYSTEM_READINESS_MANAGE }),
    readCheckoutControlPanel(),
  ]);
  return <ProtectedPageFrame>
    <ProtectedPageHeader title="Production readiness" description="Manage new orders and online payments." />
    <OperationalPanel>
      <CustomerCheckoutControls panel={panel} canManage={canManage} owner={user.role === "SUPER_ADMIN"} />
    </OperationalPanel>
    <Suspense fallback={<p role="status">Loading service settings and diagnostics…</p>}>
      <ServiceDetails isSuperAdmin={user.role === "SUPER_ADMIN"} userId={user.id} canManage={canManage} />
    </Suspense>
  </ProtectedPageFrame>;
}

async function ServiceDetails({ userId, canManage, isSuperAdmin }: { isSuperAdmin: boolean; userId: string; canManage: boolean }) {
  const result = await Promise.all([
    listAcceptanceEvidence(),
    listQaFunctionalAcceptanceEvidence(),
    getProductionReadiness(),
    getReleaseProviderConfiguration().catch(() => null),
  ]).catch(() => null);
  if (!result) return <p role="status">Some diagnostics are unavailable. Refresh to retry.</p>;
  const [records, qaRecords, matrix, releaseProviders] = result;
  const { parcelEngineering } = matrix;
  return <OperationalPanel>
    <div className="space-y-5">
      <MarketplaceAvailability counts={matrix.storefrontEligibility} />
      <details>
        <summary className="cursor-pointer py-3 font-semibold">Automated tests</summary>
      <section aria-labelledby="parcel-engineering-heading" className="mb-8 space-y-4 rounded-xl border border-[var(--kt-border)] bg-white p-5">
        <div>
          <h2 id="parcel-engineering-heading" className="font-semibold text-[var(--kt-brand-navy)]">Parcel delivery — automated engineering verification</h2>
          <p className="mt-1 text-sm text-[var(--kt-text-soft)]">Exact serving revision: {parcelEngineering.releaseSha?.slice(0, 12) ?? "Unavailable"}. Results are read automatically from the named GitHub test jobs. These tests run automatically. No test purchase or device demonstration is required.</p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {parcelEngineering.checks.map(check => <div key={check.key} className="rounded-lg border border-[var(--kt-border)] p-4">
            <h3 className="text-sm font-semibold text-[var(--kt-brand-navy)]">{check.label}</h3>
            <p className="mt-2 text-sm font-medium">{check.status === "TESTS_PASSED" ? "Automated tests passed" : check.status === "FAILED" ? "Required test unsuccessful" : check.status === "PENDING" ? "Tests pending" : "Evidence unavailable"}</p>
            <p className="mt-1 text-xs text-[var(--kt-text-soft)]">{check.passed} / {check.total} required jobs passed</p>
            {check.status !== "TESTS_PASSED" && <details className="mt-2 text-xs text-[var(--kt-text-soft)]"><summary>Outstanding test jobs</summary><ul className="mt-1 list-inside list-disc">{check.checks.filter(job => job.status !== "TESTS_PASSED").map(job => <li key={job.workflow + ":" + job.name}>{job.name} — {job.status}</li>)}</ul></details>}
          </div>)}
        </div>
        <div className="flex flex-wrap gap-4 text-xs">
          {parcelEngineering.workflows.ci && <a className="underline" href={`https://github.com/analyticsmath/KT-Courier/actions/runs/${parcelEngineering.workflows.ci}`}>CI evidence</a>}
          {parcelEngineering.workflows.certification && <a className="underline" href={`https://github.com/analyticsmath/KT-Courier/actions/runs/${parcelEngineering.workflows.certification}`}>Engineering certification evidence</a>}
          <span>Full exact-SHA certification: {parcelEngineering.certifiedSha ? "passed" : "not yet verified"}.</span>
        </div>
      </section>
      </details>
      <details>
        <summary className="cursor-pointer py-3 font-semibold">Service settings · {matrix.commercialLaunchScope.proposal ? "Pending · " + commercialLaunchScopeLabel(matrix.commercialLaunchScope.proposal.mode) : commercialLaunchScopeLabel(matrix.commercialLaunchScope.mode)}</summary>
      <CommercialLaunchScopeControls key={matrix.commercialLaunchScope.version} scope={matrix.commercialLaunchScope} canManage={canManage} actorUserId={userId} isSuperAdmin={isSuperAdmin} />
      {canManage && matrix.moduleActivations.developerApi && (
        <ModuleActivationControl
          key={matrix.moduleActivations.developerApi.version}
          canManage={canManage} actorUserId={userId} isSuperAdmin={isSuperAdmin}
          moduleKey="DEVELOPER_API"
          title="Developer API and outbound webhooks"
          initialState={matrix.moduleActivations.developerApi}
        />
      )}
      <section aria-labelledby="growth-module-activation-heading" className="mb-7 space-y-3 rounded-xl border border-[var(--kt-border)] bg-white p-5">
        <h2 id="growth-module-activation-heading" className="font-semibold text-[var(--kt-brand-navy)]">Growth programme activation</h2>
        <p className="text-sm text-[var(--kt-text-soft)]">A Super Admin can activate a configured programme directly. Other administrators submit a draft for review. Approval does not override the commercial launch scope, signed operating grant or programme-specific business policies.</p>
        <div className="grid gap-3 lg:grid-cols-3">
          {([
            ["SUBSCRIPTIONS", "Merchant Subscriptions", matrix.moduleActivations.subscriptions],
            ["PROMOTERS", "Promoters / KT50", matrix.moduleActivations.promoters],
            ["ADVERTISING", "Advertising & Marketing", matrix.moduleActivations.advertising],
          ] as const).map(([moduleKey, title, state]) => state
            ? <OptionalCommercialModuleControls key={moduleKey + ":" + state.version + ":" + state.runtimeConfigured} moduleKey={moduleKey} title={title} initialState={state} canManage={canManage} actorUserId={userId} isSuperAdmin={isSuperAdmin} />
            : <p key={moduleKey} role="status" className="text-sm">{title}: activation state unavailable. Reload before making changes.</p>
          )}
        </div>
      </section>
      </details>
      <details>
        <summary className="cursor-pointer py-3 font-semibold">Technical details and other services</summary>
      <ProductionReadinessBoard
        capabilities={matrix.capabilities}
        capabilityMatrix={matrix.capabilityMatrix}
        matrixReconciliation={matrix.matrixReconciliation}
        moduleActivations={matrix.moduleActivations}
        envSchema={matrix.envSchema}
        commerceActivation={matrix.commerceActivation}
        entityConfigurationStatus={matrix.entityConfigurationStatus}
        convergence={matrix.convergence}
        releaseProviders={releaseProviders}
        closurePlan={matrix.closurePlan}
      />
      </details>
      <details>
        <summary className="cursor-pointer py-3 font-semibold">Optional test records and release history</summary>
        <section aria-label="Separate live acceptance observations" className="mb-6 space-y-2 rounded-xl border border-[var(--kt-border)] p-4">
          <h2 className="font-semibold">Recorded observations</h2>
          <p className="text-sm">Recording a previous payment or GPS test here is optional. This history does not switch checkout on or off.</p>
          <ul className="space-y-1 text-sm">{matrix.liveAcceptanceChecks.map(check => <li key={check.key}>{check.key.replace(/_/g, " ")}: {check.status === "READY" ? "Approved record" : check.reasonCode}</li>)}</ul>
        </section>
        <ProductionAcceptanceEvidence viewerId={userId} records={records} qaRecords={qaRecords} canManage={canManage} />
      </details>
    </div>
  </OperationalPanel>;
}
