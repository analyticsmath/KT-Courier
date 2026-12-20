"use client";

import { useState } from "react";
import { summarizeReadinessResponsibility } from "@/lib/production-readiness/responsibility";
import { commercialLaunchScopeLabel } from "@/lib/runtime/commercial-launch-profile";
import Link from "next/link";
import {
  PRODUCTION_READINESS_CAPABILITY_ROUTES as routes,
  type Capability,
  type CapabilityStatus,
} from "@/lib/production-readiness/contracts";
import type { CapabilityMatrixEntry } from "@/lib/production-readiness/capability-matrix.service";
import { resolveExcludedCapabilityMatrixKeys } from "@/lib/production-readiness/reconciliation";
import type { MatrixReconciliationSummary } from "@/lib/production-readiness/reconciliation";
import type { EnvSchemaVerificationReport } from "@/lib/runtime/env-schema-verifier";
import type { ReleaseProviderConfiguration } from "@/lib/production-readiness/release-provider-configuration.server";
import type { CommerceActivation } from "@/lib/runtime/commerce-activation";
import type { GovernedModuleActivationState } from "@/lib/governance/module-activation";
import type {
  ExecutableClosureActionItem,
  ProductionConvergenceSummary,
} from "@/lib/production-readiness/closure-prefill";

type EntityConfigurationStatus = Readonly<{
  storefrontStoresTotal: number | null;
  storefrontStoresActive: number | null;
  approvedDriversActive: number | null;
  paymentProviderConfigured: boolean;
  paymentProviderActive?: boolean;
  paymentProviderEnvironment: string;
  repairLinks: readonly { label: string; href: string }[];
}>;

const matrixActionLinks: Readonly<Record<string, { href: string; label: string }>> = {
  PAYSTACK_CARD: { href: "/admin/payment-providers", label: "Card provider diagnostics" },
  PAYSTACK_EFT: { href: "/admin/payment-providers", label: "Provider configuration" },
  COD_DEPOSIT_AND_CASH: { href: "/admin/payment-policies", label: "Cash payment policies" },
  STORE_CHECKOUT: { href: "/admin/stores?status=CHECKOUT_BLOCKED", label: "Store checkout review" },
  STORE_GO_LIVE_CERTIFICATION: { href: "/admin/stores?status=CHECKOUT_BLOCKED", label: "Store certification" },
  PROMOTIONS: { href: "/admin/promotions", label: "Promotion settings" },
  NOTIFICATIONS_AND_EMAIL: { href: "/admin/notifications/customer-orders", label: "Notification review" },
  DEVELOPER_API: { href: "/admin/developers", label: "Developer API approval" },
  PRIVACY_AND_RETENTION: { href: "/admin/retention-policies", label: "Retention policy review" },
  SUBSCRIPTIONS: { href: "#module-subscriptions", label: "Subscription approval" },
  PROMOTERS: { href: "#module-promoters", label: "KT50 approval" },
  ADVERTISING: { href: "#module-advertising", label: "Advertising approval" },
};

type Owner = Capability["owner"];
const owners: Owner[] = ["ENGINEERING", "OPERATIONS", "FINANCE", "ADMIN_REVIEW", "CLIENT"];
const ownerNames: Record<Owner, string> = {
  ENGINEERING: "Engineering", OPERATIONS: "Delivery operations", FINANCE: "Finance & settlement", ADMIN_REVIEW: "Independent review", CLIENT: "Client authority",
};
const statusNames: Record<CapabilityStatus, string> = {
  READY: "Verified ready", DISABLED_BY_POLICY: "Excluded by policy", BLOCKED_CONFIGURATION: "Configuration required",
  BLOCKED_EXTERNAL_INPUT: "External decision required", BLOCKED_HUMAN_APPROVAL: "Approval required", BLOCKED_LIVE_ACCEPTANCE: "Acceptance pending",
};
const isBlocker = (s: CapabilityStatus) => s !== "READY" && s !== "DISABLED_BY_POLICY";
const readable = (s: string) => s.replaceAll("_", " ").toLowerCase().replace(/^./, c => c.toUpperCase());

export function ProductionReadinessBoard({
  capabilities,
  capabilityMatrix = [],
  matrixReconciliation,
  moduleActivations,
  envSchema,
  commerceActivation,
  entityConfigurationStatus,
  convergence,
  releaseProviders,
  closurePlan = [],
}: {
  capabilities: Capability[];
  capabilityMatrix?: readonly CapabilityMatrixEntry[];
  matrixReconciliation?: MatrixReconciliationSummary;
  moduleActivations?: {
    reporting: GovernedModuleActivationState | null;
    developerApi: GovernedModuleActivationState | null;
    subscriptions?: GovernedModuleActivationState | null;
    promoters?: GovernedModuleActivationState | null;
    advertising?: GovernedModuleActivationState | null;
  };
  envSchema?: EnvSchemaVerificationReport;
  commerceActivation?: CommerceActivation;
  entityConfigurationStatus?: EntityConfigurationStatus;
  convergence?: ProductionConvergenceSummary;
  releaseProviders?: ReleaseProviderConfiguration | null;
  closurePlan?: readonly ExecutableClosureActionItem[];
}) {
  const [view, setView] = useState<"ALL" | "BLOCKERS">("ALL");
  const excludedSet = resolveExcludedCapabilityMatrixKeys(
    convergence?.commercialScope.excludedCapabilities,
  );
  const ready = capabilities.filter(c => c.status === "READY").length;
  const excluded = capabilities.filter(c => c.status === "DISABLED_BY_POLICY").length;
  const deferred = new Set(matrixReconciliation?.deferredRegisterChecks ?? []);
  const inScope = capabilities.filter(c => !deferred.has(c.key));
  const blockers = inScope.filter(c => isBlocker(c.status));
  const blocked = blockers.length;
  const byResponsibility = summarizeReadinessResponsibility(inScope);
  const paymentStep = closurePlan.find(step => step.id === "closure-payment_integration_acceptance");
  const filtered = view === "BLOCKERS" ? blockers : capabilities;

  return <section aria-labelledby="launch-gates-heading" className="space-y-7">
    <header className="space-y-2">
      <h2 id="launch-gates-heading" className="text-xl font-semibold tracking-tight text-[var(--kt-brand-navy)]">Launch control</h2>
      <p className="max-w-3xl text-sm leading-6 text-[var(--kt-text-soft)]">The readiness register distinguishes exact-release software certification from configuration and approval gates. Engineering-verified workflows do not assert completed live transactions or grant commercial authorization. The live capability matrix and operating grant remain separate.</p>
    </header>
    <section aria-label="Who needs to act" className="grid gap-3 md:grid-cols-3">
      {([
        ["DEVELOPMENT", "Software and test checks", "Developer: exact-release engineering verification."],
        ["DEPLOYMENT", "Production configuration and evidence", "Release operator: deployment, provider and worker health."],
        ["BUSINESS_OPERATIONS", "Business setup and routine approvals", "Administrators: configure business policies and review real records."],
      ] as const).map(([key, label, description]) => <div key={key} className="rounded-xl border border-[var(--kt-border)] bg-white p-4">
        <h3 className="font-semibold text-sm">{label}</h3>
        <p className="mt-1 text-2xl font-semibold">{byResponsibility[key].length}</p>
        <p className="text-xs text-[var(--kt-text-muted)]">{description}</p>
        {byResponsibility[key].length > 0 && <ul className="mt-2 space-y-1 text-xs">{byResponsibility[key].map(entry => <li key={entry.key}>
          <Link className="underline" href={routes[entry.key]?.href ?? (key === "DEVELOPMENT" ? "https://github.com/analyticsmath/KT-Courier/actions" : "#launch-gates-heading")}>{readable(entry.key)}</Link>
        </li>)}</ul>}
      </div>)}
    </section>
    <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-[var(--kt-border)] bg-[var(--kt-border)] sm:grid-cols-3">
      {[
        { label: "Commercial launch checks outstanding", count: blocked, subtitle: "Includes deployment evidence and business approval; not a software defect count", strong: true },
        { label: "Verified ready", count: ready, subtitle: "Passed their configured gate", strong: false },
        { label: "Excluded by policy", count: excluded, subtitle: "Not part of this launch", strong: false },
      ].map(k => <div key={k.label} className="space-y-3 bg-white p-5 sm:p-6">
        <dt className="text-sm font-medium text-[var(--kt-text-soft)]">{k.label}</dt>
        <dd className={`text-3xl font-semibold tracking-tight ${k.strong && blocked > 0 ? "text-[var(--kt-red)]" : "text-[var(--kt-brand-navy)]"}`}>
          {k.count}<span className="sr-only"> {k.label.toLowerCase()}</span>
        </dd>
        <p className="text-xs text-[var(--kt-text-muted)]">{k.subtitle}</p>
      </div>)}
    </dl>
    <p className="sr-only">{blocked} launch blockers, {ready} verified ready, {excluded} excluded by policy.</p>
    {matrixReconciliation && (
      <div className="rounded-xl border border-[var(--kt-border)] bg-white p-4 text-xs text-[var(--kt-text-soft)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-[var(--kt-brand-navy)]">
            Scope reconciliation: {matrixReconciliation.overallStatus} (in-scope register blockers: {matrixReconciliation.inScopeRegisterBlockers?.length ?? blocked}, matrix blockers: {matrixReconciliation.inScopeMatrixBlockers.length})
          </span>
          <span className="font-mono">
            Register ready: {ready} · Excluded by policy: {matrixReconciliation.excludedCapabilities.join(", ") || "None"}
          </span>
        </div>
        {matrixReconciliation.fullPlatformStatus && <p className="mt-2">Full platform: <strong>{matrixReconciliation.fullPlatformStatus}</strong>. All {matrixReconciliation.fullPlatformRegisterBlockers?.length ?? blocked} register blockers are listed under All checks. {deferred.size} checks are deferred from this launch. Their evidence is shown separately.</p>}
        {matrixReconciliation.inScopeMatrixBlockers.length > 0 && (
          <p className="mt-1 font-mono text-[11px] text-[#875224]">
            Matrix blockers preventing unrestricted ready: {matrixReconciliation.inScopeMatrixBlockers.join(", ")}
          </p>
        )}
      </div>
    )}
    {(convergence || closurePlan.length > 0) && (
      <section aria-labelledby="convergence-posture-heading" className="space-y-4 rounded-xl border border-[var(--kt-border)] bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="convergence-posture-heading" className="text-sm font-semibold text-[var(--kt-brand-navy)]">
            Runtime convergence, storefront eligibility &amp; closure queue
          </h3>
          {convergence && (
            <span className="rounded bg-[var(--kt-surface-muted)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--kt-brand-navy)]">
              {commercialLaunchScopeLabel(convergence.commercialScope.mode)}
            </span>
          )}
        </div>
        {convergence && (
          <dl className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-[var(--kt-text-muted)]">Serving SHA / Deployment</dt>
              <dd className="font-mono font-semibold text-[var(--kt-brand-navy)]">
                {convergence.servingSha ? convergence.servingSha.slice(0, 12) : "UNSET"}
                {convergence.servingDeploymentId ? ` (${convergence.servingDeploymentId.slice(0, 12)})` : ""}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--kt-text-muted)]">Control Pause / Effective Checkout</dt>
              <dd className="font-semibold text-[var(--kt-brand-navy)]">
                {convergence.governedControlPaused ? "PAUSED" : "UNPAUSED"} / {convergence.effectivePublicCheckoutExposed ? "EXPOSED" : `LOCKED (${convergence.commercePrimaryBlockReason ?? "BLOCKED"})`}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--kt-text-muted)]">Release Operating Grant</dt>
              <dd className="font-mono font-semibold text-[var(--kt-brand-navy)]">
                {convergence.releaseAuthorization.status}
                {convergence.releaseAuthorization.remainingMs !== null
                  ? ` (${Math.floor(convergence.releaseAuthorization.remainingMs / 86_400_000)}d left${convergence.releaseAuthorization.renewalRecommended ? " · RENEW" : ""})`
                  : ""}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--kt-text-muted)]">Storefront Certified / DB Active</dt>
              <dd className="font-semibold text-[var(--kt-brand-navy)]">
                {convergence.storefrontEligibility
                  ? `${convergence.storefrontEligibility.publiclyCertifiedActiveStores} public / ${convergence.storefrontEligibility.nonQaActiveStores} active`
                  : "Unavailable"}
              </dd>
            </div>
          </dl>
        )}
        {convergence?.storefrontEligibility && (
          <p className="rounded-lg bg-[var(--kt-surface-muted)] p-3 text-xs text-[var(--kt-text-soft)]">
            {convergence.storefrontEligibility.summary}
            {" "}Store onboarding is an individual vendor/administrator operation; an incomplete store stays hidden without counting as an unfinished software workflow.
          </p>
        )}
        {convergence && !convergence.releaseAuthorization.authorized && <div className="rounded-lg border border-[var(--kt-border)] p-3 text-xs space-y-2">
          <h4 className="font-semibold">Release authorization — release operator</h4>
          <p>When the exact release is certified, deployment parity and a genuine protected-data audit are recorded, the independent release authority must validate its signed evidence. This is not a vendor setup task.</p>
          <p className="font-semibold">Independent provider configuration (not commercial approval)</p>
          {releaseProviders ? <ul className="list-inside list-disc space-y-1">
            <li>GitHub Actions artifact reader: {readable(releaseProviders.github)}</li>
            <li>Vercel deployment viewer: {readable(releaseProviders.vercel)}</li>
            <li>Railway workspace viewer: {readable(releaseProviders.railway)}</li>
          </ul> : <p>Provider configuration diagnostic unavailable; the release operator must verify the independent authority connection.</p>}
          <Link href="https://github.com/analyticsmath/KT-Courier/blob/main/services/release-authority/README.md" className="block underline">Release-operator configuration requirements</Link>
          <Link href="https://github.com/analyticsmath/KT-Courier/actions/workflows/production-release-authorization.yml" className="underline">Open protected release authorization workflow</Link>
        </div>}
        {closurePlan.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--kt-text-soft)]">
              Ordered closure steps ({closurePlan.length})
            </h4>
            <ul className="space-y-2 text-xs">
              {closurePlan.map((step) => (
                <li key={step.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-[var(--kt-border)] p-3">
                  <div className="space-y-1">
                    <div className="font-semibold text-[var(--kt-brand-navy)]">
                      {step.title} <span className="font-mono text-[11px] font-normal text-[var(--kt-text-muted)]">[{step.blockerCode}]</span>
                    </div>
                    <p className="text-[var(--kt-text-soft)]">{step.summary}</p>
                  </div>
                  <Link href={step.targetRoute} className="shrink-0 font-mono text-[11px] font-semibold text-[var(--kt-brand-blue)] underline underline-offset-2">
                    {readable(step.actionKind)}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    )}
    {moduleActivations && (moduleActivations.reporting || moduleActivations.developerApi || moduleActivations.subscriptions || moduleActivations.promoters || moduleActivations.advertising) && (
      <div className="rounded-xl border border-[var(--kt-border)] bg-white p-4 text-xs text-[var(--kt-text-soft)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-[var(--kt-brand-navy)]">Governed module dual-control activations</span>
          <span>Activate individually via Admin Reports, Developers, or Scope Governance consoles</span>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[
            { label: "Reporting & CSV exports", state: moduleActivations.reporting, href: "/admin/reports" },
            { label: "Developer API & webhooks", state: moduleActivations.developerApi, href: "/admin/developers" },
            ...(moduleActivations.subscriptions ? [{ label: "Merchant Subscriptions", state: moduleActivations.subscriptions, href: "/admin/production-readiness#module-subscriptions" }] : []),
            ...(moduleActivations.promoters ? [{ label: "Promoters / KT50", state: moduleActivations.promoters, href: "/admin/production-readiness#module-promoters" }] : []),
            ...(moduleActivations.advertising ? [{ label: "Advertising & Marketing", state: moduleActivations.advertising, href: "/admin/production-readiness#module-advertising" }] : []),
          ].map(({ label, state, href }) => (
            <div key={label} className="rounded-lg bg-[var(--kt-surface-muted)] p-3">
              <div className="flex items-center justify-between gap-2">
                <Link href={href} className="font-semibold text-[var(--kt-brand-navy)] underline underline-offset-2">{label}</Link>
                <span className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold ${state?.active ? "bg-[#edf7f0] text-[#236547]" : "bg-[#fff2e7] text-[#875224]"}`}>
                  {state ? (state.active ? "ACTIVE" : state.status) : "UNKNOWN"}
                </span>
              </div>
              {state?.blockerCode && (
                <p className="mt-1 font-mono text-[11px] text-[#875224]">{state.blockerCode}</p>
              )}
            </div>
          ))}
        </div>
      </div>
    )}
    {(commerceActivation || envSchema || entityConfigurationStatus) && (
      <div className="grid gap-4 lg:grid-cols-2">
        <section aria-labelledby="code-capability-view-heading" className="space-y-3 rounded-xl border border-[var(--kt-border)] bg-white p-5">
          <h3 id="code-capability-view-heading" className="text-sm font-semibold text-[var(--kt-brand-navy)]">
            Code capability &amp; global switch posture
          </h3>
          <p className="text-xs leading-5 text-[var(--kt-text-soft)]">
            Software capabilities and sandbox checks are strictly separated from live entity approvals. Secrets are never shown here.
          </p>
          {commerceActivation && (
            <dl className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <dt className="text-[var(--kt-text-muted)]">KT_COMMERCE_ENABLED</dt>
                <dd className="font-mono font-semibold text-[var(--kt-brand-navy)]">
                  {commerceActivation.globalRequested ? "true" : "false"} ({commerceActivation.switchSource})
                </dd>
              </div>
              <div>
                <dt className="text-[var(--kt-text-muted)]">Public checkout exposed</dt>
                <dd className="font-semibold text-[var(--kt-brand-navy)]">
                  {commerceActivation.publicCheckoutExposed ? "YES" : `NO (${commerceActivation.primaryBlockReason ?? "LOCKED"})`}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--kt-text-muted)]">Paystack mode</dt>
                <dd className="font-mono font-semibold text-[var(--kt-brand-navy)]">
                  {commerceActivation.paystackMode} / {commerceActivation.paystackEnvironment}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--kt-text-muted)]">Customer bank withdrawal</dt>
                <dd className="font-mono font-semibold text-[#875224]">FORBIDDEN_BY_POLICY</dd>
              </div>
            </dl>
          )}
          {envSchema && (
            <div className="rounded-lg bg-[var(--kt-surface-muted)] p-3 text-xs">
              <div className="flex items-center justify-between font-medium text-[var(--kt-brand-navy)]">
                <span>Environment schema check ({envSchema.runtime})</span>
                <span>{envSchema.valid ? "VALID" : `${envSchema.errorCount} ERROR(S)`}</span>
              </div>
              {envSchema.checks.filter((c) => c.severity !== "INFO").length > 0 && (
                <ul className="mt-2 space-y-1 text-[11px] text-[var(--kt-text-soft)]">
                  {envSchema.checks.filter((c) => c.severity !== "INFO").slice(0, 5).map((item) => (
                    <li key={`${item.key}-${item.code}`}>
                      <span className="font-mono font-semibold">{item.key}</span>: {item.code}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
        {entityConfigurationStatus && (
          <section aria-labelledby="live-entity-status-heading" className="space-y-3 rounded-xl border border-[var(--kt-border)] bg-white p-5">
            <h3 id="live-entity-status-heading" className="text-sm font-semibold text-[var(--kt-brand-navy)]">
              Live entity &amp; external configuration status
            </h3>
            <p className="text-xs leading-5 text-[var(--kt-text-soft)]">
              Real store go-live, driver approvals, banking credentials, and regional tariffs live in operator records and must never be auto-fabricated by code.
            </p>
            <dl className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <dt className="text-[var(--kt-text-muted)]">Active stores</dt>
                <dd className="font-semibold text-[var(--kt-brand-navy)]">
                  {entityConfigurationStatus.storefrontStoresActive ?? "—"} / {entityConfigurationStatus.storefrontStoresTotal ?? "—"}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--kt-text-muted)]">Approved active drivers</dt>
                <dd className="font-semibold text-[var(--kt-brand-navy)]">
                  {entityConfigurationStatus.approvedDriversActive ?? "—"}
                </dd>
              </div>
              <div>
                <dt className="text-[var(--kt-text-muted)]">Payment gateway</dt>
                <dd className="font-semibold text-[var(--kt-brand-navy)]">
                  {entityConfigurationStatus.paymentProviderConfigured ? `Configured (${entityConfigurationStatus.paymentProviderEnvironment}) · ${entityConfigurationStatus.paymentProviderActive ? "Active" : "Activation locked"}` : "Not configured"}
                </dd>
              </div>
            </dl>
            <div className="flex flex-wrap gap-3 pt-1 text-xs">
              {entityConfigurationStatus.repairLinks.map((link) => (
                <Link key={link.href} href={link.href} className="font-semibold text-[var(--kt-brand-blue)] underline underline-offset-4">
                  {link.label}
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    )}
    {capabilityMatrix.length > 0 && (
      <section aria-labelledby="capability-matrix-heading" className="space-y-3">
        <div>
          <h3 id="capability-matrix-heading" className="font-semibold text-[var(--kt-brand-navy)]">Read-only capability &amp; live activation matrix</h3>
          <p className="mt-1 text-sm text-[var(--kt-text-soft)]">Source implementation, runtime credentials, external entitlements, admin policy, and worker health are measured independently so no software deployment can claim live activation prematurely. Capabilities excluded from initial v1 launch policy remain activation-locked without counting as in-scope launch blockers.</p>
          <p className="mt-1 text-xs font-mono text-[var(--kt-text-soft)]">
            In-scope eligible: {capabilityMatrix.filter((r) => !excludedSet.has(r.key) && r.eligibleForLiveUse).length} / {capabilityMatrix.filter((r) => !excludedSet.has(r.key)).length}
            {" · "}In-scope blockers: {capabilityMatrix.filter((r) => !excludedSet.has(r.key) && !r.eligibleForLiveUse).length}
            {" · "}Excluded by policy (locked): {capabilityMatrix.filter((r) => excludedSet.has(r.key)).length}
          </p>
        </div>
        <div className="overflow-x-auto rounded-xl border border-[var(--kt-border)] bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--kt-border)] bg-[var(--kt-surface-muted)] font-semibold text-[var(--kt-text-soft)]">
              <tr>
                <th className="p-3">Capability</th>
                <th className="p-3">Source</th>
                <th className="p-3">Isolated SHA</th>
                <th className="p-3">Runtime</th>
                <th className="p-3">External Auth</th>
                <th className="p-3">Admin Policy</th>
                <th className="p-3">Worker</th>
                <th className="p-3">Policy / Live Status</th>
                <th className="p-3">Blocker</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--kt-border)]">
              {capabilityMatrix.map((row) => {
                const excludedByPolicy = excludedSet.has(row.key);
                const actionLink = row.key === "PAYSTACK_CARD" && paymentStep
                  ? { href: paymentStep.targetRoute, label: paymentStep.actionKind === "INDEPENDENT_REVIEW"
                    ? "Review saved payment evidence" : "Payment acceptance" }
                  : matrixActionLinks[row.key];
                return (
                  <tr key={row.key}>
                    <td className="p-3 font-medium text-[var(--kt-brand-navy)]">{row.label}</td>
                    <td className="p-3">{row.sourceImplemented ? "Yes" : "No"}</td>
                    <td className="p-3 font-mono">{row.isolatedTestPassSha ? row.isolatedTestPassSha.slice(0, 8) : "Unrecorded"}</td>
                    <td className="p-3">{row.runtimeConfigured ? "Configured" : "Pending"}</td>
                    <td className="p-3">{row.externalEntitlementApproved ? "Approved" : "Locked"}</td>
                    <td className="p-3">{row.adminPolicyEffective ? "Effective" : "Pending"}</td>
                    <td className="p-3">{row.schedulerRegisteredAndHealthy === null ? "N/A" : row.schedulerRegisteredAndHealthy ? "Healthy" : "Blocked"}</td>
                    <td className="p-3">
                      {excludedByPolicy ? (
                        <span className="inline-block rounded bg-[var(--kt-surface-muted)] px-2 py-0.5 font-semibold text-[var(--kt-text-soft)]">
                          EXCLUDED_BY_POLICY
                        </span>
                      ) : (
                        <span className={`inline-block rounded px-2 py-0.5 font-semibold ${row.eligibleForLiveUse ? "bg-[#edf7f0] text-[#236547]" : "bg-[#fff2e7] text-[#875224]"}`}>
                          {row.eligibleForLiveUse ? "ELIGIBLE" : "BLOCKED"}
                        </span>
                      )}
                    </td>
                    <td className="p-3 font-mono text-[11px] text-[var(--kt-text-soft)]">
                      {row.lastBlockerCode ?? "NONE"}
                      {excludedByPolicy ? " (excluded from v1 scope; locked)" : ""}
                      {!row.eligibleForLiveUse && actionLink && <Link href={actionLink.href} className="mt-1 block font-sans font-semibold text-[var(--kt-brand-blue)] underline underline-offset-2">{actionLink.label}</Link>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    )}
    <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--kt-border)] pb-4">
      <div><h3 className="font-semibold text-[var(--kt-brand-navy)]">Release acceptance register</h3><p className="mt-1 text-sm text-[var(--kt-text-soft)]">{capabilities.length} evidence-backed checks · organized by responsible team</p></div>
      <div role="group" aria-label="Filter release checks" className="inline-flex gap-1 rounded-lg border border-[var(--kt-border)] bg-white p-1">
        {(["ALL", "BLOCKERS"] as const).map(v => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)} className={`min-h-11 rounded-md px-4 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--kt-brand-blue)] ${view === v ? "bg-[var(--kt-brand-navy)] text-white" : "text-[var(--kt-text-soft)] hover:bg-[var(--kt-surface-muted)]"}`}>{v === "ALL" ? "All checks" : "Launch blockers"}</button>)}
      </div>
    </div>
    {capabilities.length === 0 ? <div role="status" className="rounded-xl border border-dashed border-[var(--kt-border)] p-8 text-sm text-[var(--kt-text-soft)]">No readiness evidence available. This does not authorize launch. Check the readiness service and database connection.</div> :
      <div className="space-y-8">
        {owners.map(owner => {
          const entries = filtered.filter(c => c.owner === owner).sort((a,b) => Number(isBlocker(b.status)) - Number(isBlocker(a.status)) || a.key.localeCompare(b.key));
          return entries.length ? <section key={owner} aria-label={ownerNames[owner]} className="space-y-3">
            <div className="flex items-center justify-between gap-3"><h4 className="text-sm font-semibold uppercase tracking-wide text-[var(--kt-text-soft)]">{ownerNames[owner]}</h4><span className="text-xs text-[var(--kt-text-muted)]">{entries.length} {entries.length === 1 ? "check" : "checks"}</span></div>
            <div className="overflow-hidden rounded-xl border border-[var(--kt-border)] bg-white divide-y divide-[var(--kt-border)]">
              {entries.map(c => <article key={c.key} className="space-y-3 px-5 py-5 sm:px-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1"><h5 className="font-semibold text-[var(--kt-brand-navy)]">{readable(c.key)}{deferred.has(c.key) && " (deferred from this launch)"}</h5><p className="max-w-3xl text-sm leading-6 text-[var(--kt-text-soft)]">{c.safeSummary}</p></div>
                  <span className={`shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold ${c.status === "READY" ? "bg-[#edf7f0] text-[#236547]" : c.status === "DISABLED_BY_POLICY" ? "bg-[var(--kt-surface-muted)] text-[var(--kt-text-soft)]" : "bg-[#fff2e7] text-[#875224]"}`}>{statusNames[c.status]}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-[var(--kt-text-muted)]"><span>Reason: <code className="font-mono">{c.reasonCode}</code></span>{routes[c.key] && <Link href={routes[c.key].href} className="font-semibold text-[var(--kt-brand-blue)] underline underline-offset-4">{routes[c.key].label}</Link>}</div>
                {c.evidence && Object.keys(c.evidence).length > 0 && <details className="text-xs text-[var(--kt-text-soft)]"><summary className="cursor-pointer py-1 font-medium">View recorded evidence</summary><dl className="mt-3 grid gap-3 rounded-lg bg-[var(--kt-surface-muted)] p-4 sm:grid-cols-2">{Object.entries(c.evidence).map(([key,value]) => <div key={key} className="min-w-0"><dt className="mb-1 text-[var(--kt-text-muted)]">{readable(key)}</dt><dd className="break-words font-medium text-[var(--kt-brand-navy)]">{Array.isArray(value) ? value.join("; ") || "None" : value == null ? "Not recorded" : String(value)}</dd></div>)}</dl></details>}
              </article>)}
            </div>
          </section> : null;
        })}
      </div>}
  </section>;
}
