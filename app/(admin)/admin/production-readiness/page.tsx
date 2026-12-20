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
  const [canManage, records, qaRecords, matrix, releaseProviders] = await Promise.all([
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.SYSTEM_READINESS_MANAGE }),
    listAcceptanceEvidence(),
    listQaFunctionalAcceptanceEvidence(),
    getProductionReadiness(),
    getReleaseProviderConfiguration(),
  ]);
  const { parcelEngineering } = matrix;
  return <ProtectedPageFrame>
    <ProtectedPageHeader title="Production readiness" description="Live operational checks, required approvals and exact-release acceptance evidence." />
    <OperationalPanel title={`Release status: ${matrix.status} (${commercialLaunchScopeLabel(matrix.commercialLaunchScope.mode)})`} description={`Evidence inspected ${new Date(matrix.generatedAt).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg", dateStyle: "medium", timeStyle: "short" })} SAST. Infrastructure health: /api/ready.`}>
      <section aria-labelledby="parcel-engineering-heading" className="mb-8 space-y-4 rounded-xl border border-[var(--kt-border)] bg-white p-5">
        <div>
          <h2 id="parcel-engineering-heading" className="font-semibold text-[var(--kt-brand-navy)]">Parcel delivery — automated engineering verification</h2>
          <p className="mt-1 text-sm text-[var(--kt-text-soft)]">Exact serving revision: {parcelEngineering.releaseSha?.slice(0, 12) ?? "Unavailable"}. Results are read automatically from the named GitHub test jobs. These are isolated engineering tests, not physical-device, live-payment or disbursement acceptance. No manual attestation is needed to display a passing test result.</p>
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
          <span>Full exact-SHA certification: {parcelEngineering.certifiedSha ? "passed" : "not yet verified"}. Commercial release gates remain separate below.</span>
        </div>
      </section>
      <CommercialLaunchScopeControls scope={matrix.commercialLaunchScope} canManage={canManage} actorUserId={user.id} />
      <section aria-labelledby="growth-module-activation-heading" className="mb-7 space-y-3 rounded-xl border border-[var(--kt-border)] bg-white p-5">
        <h2 id="growth-module-activation-heading" className="font-semibold text-[var(--kt-brand-navy)]">Growth programme activation</h2>
        <p className="text-sm text-[var(--kt-text-soft)]">Request and independently review each programme. Approval does not override the commercial launch scope, signed operating grant or programme-specific business policies.</p>
        <div className="grid gap-3 lg:grid-cols-3">
          {([
            ["SUBSCRIPTIONS", "Merchant Subscriptions", matrix.moduleActivations.subscriptions],
            ["PROMOTERS", "Promoters / KT50", matrix.moduleActivations.promoters],
            ["ADVERTISING", "Advertising & Marketing", matrix.moduleActivations.advertising],
          ] as const).map(([moduleKey, title, state]) => state
            ? <OptionalCommercialModuleControls key={moduleKey + ":" + state.version + ":" + state.runtimeConfigured} moduleKey={moduleKey} title={title} initialState={state} canManage={canManage} actorUserId={user.id} />
            : <p key={moduleKey} role="status" className="text-sm">{title}: activation state unavailable. Reload before making changes.</p>
          )}
        </div>
      </section>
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
      <div className="mt-10 border-t border-[var(--kt-border)] pt-8">
        <section aria-label="Separate live acceptance observations" className="mb-6 space-y-2 rounded-xl border border-[var(--kt-border)] p-4">
          <h2 className="font-semibold">Commercial acceptance observations (not software certification)</h2>
          <p className="text-sm">Historical live acceptance checks are retained separately. Engineering evidence does not establish that a live delivery, refund, settlement or payout occurred, and does not authorize any individual operation or public checkout.</p>
          <ul className="space-y-1 text-sm">{matrix.liveAcceptanceChecks.map(check => <li key={check.key}>{check.key.replace(/_/g, " ")}: {check.status === "READY" ? "Current approved live evidence" : check.reasonCode}</li>)}</ul>
        </section>
        <ProductionAcceptanceEvidence viewerId={user.id} records={records} qaRecords={qaRecords} canManage={canManage} />
      </div>
    </OperationalPanel>
  </ProtectedPageFrame>;
}
