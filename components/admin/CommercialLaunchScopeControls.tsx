"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { commercialLaunchScopeLabel } from "@/lib/runtime/commercial-launch-profile";
import type { GovernedCommercialLaunchScopeState } from "@/lib/governance/commercial-scope";

type SelectableProfile = "PARCEL_DIGITAL_V1" | "MARKETPLACE_DIGITAL_V1" | "CORE_LAUNCH_V1" | "FULL_COMMERCIAL_SCOPE";

export function CommercialLaunchScopeControls({
  scope, canManage, actorUserId, isSuperAdmin = false,
}: {
  scope: GovernedCommercialLaunchScopeState;
  canManage: boolean;
  actorUserId: string;
  isSuperAdmin?: boolean;
}) {
  const router = useRouter();
  const saved = scope.proposal?.mode ?? scope.mode;
  const exclusions = scope.proposal?.excludedCapabilities ?? scope.excludedCapabilities;
  const [mode, setMode] = useState<SelectableProfile | "CUSTOM">(saved);
  const changed = mode !== saved;
  const pending = scope.status === "DRAFT_REQUESTED";
  const canApprove = pending && !changed && (isSuperAdmin || scope.requestedByUserId !== actorUserId);
  const canSave = mode !== "CUSTOM" && (changed || (!pending && !scope.approved));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(action: "REQUEST_SCOPE" | "APPROVE" | "REVOKE", approve = false) {
    if (busy || !canManage || reason.trim().length < 10 || (approve && !isSuperAdmin)) return;
    if (action === "REQUEST_SCOPE" ? !canSave : action === "APPROVE" ? !canApprove : changed) return;
    setBusy(true);
    setMessage("");
    try {
      const body = action === "REQUEST_SCOPE"
        ? { action, mode, ...(approve ? { approve: true } : {}), expectedVersion: scope.version, reason }
        : { action: "REVIEW_SCOPE", decision: action, expectedVersion: scope.version, reason };
      const response = await fetch("/api/admin/production-readiness/scope", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok || !result.scope || (approve && (!result.scope.approved || result.scope.mode !== mode))) throw new Error(result.error ?? "The scope could not be updated.");
      setReason("");
      setMessage(action === "REQUEST_SCOPE" && !approve
        ? "Scope draft saved. A Super Admin or another authorised reviewer can approve it."
        : action === "APPROVE" || approve
          ? "Scope approval recorded. Check Customer checkout above for current availability."
          : "Scope revoked. Fresh admission under that scope is closed.");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The scope could not be updated.");
    } finally {
      setBusy(false);
    }
  }


  return <section aria-labelledby="commercial-scope-heading" className="mb-7 space-y-4 rounded-xl border border-[var(--kt-border)] bg-white p-5">
    <div>
      <h2 id="commercial-scope-heading" className="font-semibold text-[var(--kt-brand-navy)]">Commercial launch scope</h2>
      <p className="mt-1 text-sm text-[var(--kt-text-soft)]">
        {pending ? "Saved proposal" : "Current scope"}: <strong>{commercialLaunchScopeLabel(saved)}</strong> · {scope.status} · version {scope.version}.
        Approval defines the permitted service; it does not activate checkout.
      </p>
    </div>
    <p className="text-sm text-[var(--kt-text-soft)]">
      Digital profiles cover card and wallet payments. The combined profile includes certified marketplace purchases. Personal parcel cash on delivery has separate eligibility checks.
      Paid orders still receive fulfilment, refunds and settlement through their verified financial workflows.
      Changing services does not require a test purchase or a GPS demonstration.
    </p>
    {scope.approved && scope.version > 0 && <div className="rounded-lg border border-[var(--kt-border)] p-3 text-sm">
      <p className="font-medium">Approved scope reference for release authorisation</p>
      <code className="mt-1 block break-all text-[var(--kt-brand-navy)]">commercial_launch_scope:{scope.version}</code>
      <p className="mt-2 text-[var(--kt-text-soft)]">Use this exact reference as the signed launch_scope policy when issuing the operating grant. An older or unbound grant cannot activate newly approved growth programmes.</p>
    </div>}
    {pending && <p>Submitted reason: {scope.reason}</p>}
    {exclusions.length > 0 && <details className="text-sm text-[var(--kt-text-soft)]">
      <summary className="cursor-pointer font-medium">Capabilities outside this scope</summary>
      <ul className="mt-2 list-inside list-disc">{exclusions.map(key => <li key={key}>{key.replaceAll("_", " ")}</li>)}</ul>
    </details>}
    {canManage ? <fieldset disabled={busy || scope.readAvailable === false} className="space-y-3">
      <legend className="sr-only">Request or review a launch scope</legend>
      <label className="block text-sm font-medium" htmlFor="commercial-scope-profile">Proposed launch scope</label>
      <select id="commercial-scope-profile" value={mode} onChange={event => setMode(event.target.value as SelectableProfile | "CUSTOM")} className="min-h-11 w-full rounded-lg border border-[var(--kt-border)] bg-white px-3 text-sm">
        {saved === "CUSTOM" && <option value="CUSTOM">Saved custom scope</option>}
        <option value="PARCEL_DIGITAL_V1">Parcel delivery — card and wallet</option>
        <option value="MARKETPLACE_DIGITAL_V1">Parcel and marketplace — card and wallet</option>
        <option value="CORE_LAUNCH_V1">Core platform — parcel, cash and marketplace</option>
        <option value="FULL_COMMERCIAL_SCOPE">Full commercial platform including growth programmes</option>
      </select>
      <label className="block text-sm font-medium" htmlFor="commercial-scope-reason">Request or review reason</label>
      <textarea id="commercial-scope-reason" value={reason} onChange={event => setReason(event.target.value)} minLength={10} maxLength={500} rows={3} className="w-full rounded-lg border border-[var(--kt-border)] p-3 text-sm" placeholder="Explain the service scope and the evidence you reviewed." />
      {changed && <p role="status">The selection differs from the saved scope. Restore the saved selection to review or revoke it.</p>}
      {(changed || canSave) && <p role="alert">Saving changes the scope version and can pause checkout. Review Customer checkout after approval and re-enable eligible services if needed.</p>}
      <div className="flex flex-wrap gap-3">
        {isSuperAdmin && canSave && <button type="button" disabled={reason.trim().length < 10}
          onClick={() => void submit("REQUEST_SCOPE", true)}
          className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-4 text-sm font-semibold text-white disabled:opacity-50">Save and approve scope</button>}
        <button type="button" disabled={!canSave || reason.trim().length < 10} onClick={() => void submit("REQUEST_SCOPE")} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-4 text-sm font-semibold text-white disabled:opacity-50">Save scope draft</button>
        {scope.status === "DRAFT_REQUESTED" && <button type="button" disabled={!canApprove || reason.trim().length < 10} onClick={() => void submit("APPROVE")} className="min-h-11 rounded-lg border border-[var(--kt-border)] px-4 text-sm font-semibold disabled:opacity-50">Approve reviewed scope</button>}
        {(scope.status === "APPROVED" || scope.status === "DRAFT_REQUESTED") && <button type="button" disabled={changed || reason.trim().length < 10} onClick={() => void submit("REVOKE")} className="min-h-11 rounded-lg border border-[var(--kt-border)] px-4 text-sm font-semibold disabled:opacity-50">Revoke scope</button>}
      </div>
      {pending && !changed && !canApprove && <p className="text-sm text-[var(--kt-text-soft)]">Ask a Super Admin or another authorised administrator to review your draft.</p>}
    </fieldset> : <p className="text-sm text-[var(--kt-text-soft)]">Ask a readiness manager to change this scope. A Super Admin can save and approve it directly.</p>}
    {scope.readAvailable === false && <p role="alert">Could not verify the current scope. Refresh before making changes.</p>}
    {message && <p role="status" className="text-sm font-medium">{message}</p>}
  </section>;
}
