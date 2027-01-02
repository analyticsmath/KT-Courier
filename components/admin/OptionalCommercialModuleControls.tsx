"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { OptionalCommercialCapabilityKey } from "@/lib/governance/commercial-scope";
import type { GovernedModuleActivationState } from "@/lib/governance/module-activation";

type ModuleAction = "REQUEST_MODULE" | "APPROVE" | "REVOKE";

/** Uses the existing server-side dual-control authority; this is not a checkout override. */
export function OptionalCommercialModuleControls({
  moduleKey, title, initialState, canManage, actorUserId, isSuperAdmin = false,
}: {
  moduleKey: OptionalCommercialCapabilityKey;
  title: string;
  initialState: GovernedModuleActivationState;
  canManage: boolean;
  actorUserId: string;
  isSuperAdmin?: boolean;
}) {
  const router = useRouter();
  const [state, setState] = useState(initialState);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const pending = state.status === "DRAFT_REQUESTED";
  const canRequest = state.runtimeConfigured && (state.status === "UNREQUESTED" || state.status === "REVOKED");
  const canApprove = state.runtimeConfigured && pending && (isSuperAdmin || state.requestedByUserId !== actorUserId);
  const canRevoke = pending || state.status === "APPROVED";
  const validReason = reason.trim().length >= 10 && reason.trim().length <= 500;

  async function submit(action: ModuleAction, approve = false) {
    if (approve && !isSuperAdmin) return;
    if (!canManage || busy || !validReason ||
      (action === "REQUEST_MODULE" ? !canRequest : action === "APPROVE" ? !canApprove : !canRevoke)) return;
    setBusy(true);
    setMessage("");
    const body = action === "REQUEST_MODULE"
      ? { action, moduleKey, ...(approve ? { approve: true } : {}), expectedVersion: state.version, reason: reason.trim() }
      : { action: "REVIEW_MODULE", decision: action, moduleKey, expectedVersion: state.version, reason: reason.trim() };
    try {
      const response = await fetch("/api/admin/production-readiness/scope", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok || !result.module || (approve && !result.module.active)) throw new Error(result.error ?? "Module activation could not be updated.");
      setState(result.module);
      setReason("");
      setMessage(action === "REQUEST_MODULE" && !approve
        ? "Draft saved. A Super Admin or another authorised reviewer can approve it."
        : action === "APPROVE" || approve
          ? "Module approval recorded. Commercial scope, signed release authorisation and business policies still apply."
          : "Module activation revoked.");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Module activation could not be updated.");
    } finally {
      setBusy(false);
    }
  }

  const fieldId = `optional-module-reason-${moduleKey.toLowerCase()}`;
  return <section id={`module-${moduleKey.toLowerCase()}`} aria-labelledby={`${fieldId}-heading`} className="scroll-mt-6 space-y-3 rounded-lg border border-[var(--kt-border)] p-4">
    <h3 id={`${fieldId}-heading`} className="font-semibold text-[var(--kt-brand-navy)]">{title}</h3>
    <p className="text-sm"><strong>{state.active ? "ACTIVE" : state.status}</strong> · version {state.version}</p>
    <p className="text-sm text-[var(--kt-text-soft)]">{state.summary}</p>
    {state.reason && <p className="break-words text-sm">Request reason: {state.reason}</p>}
    {!state.runtimeConfigured && <p className="text-sm">Production configuration must be completed by the release operator before requesting or approving this module.</p>}
    {pending && !isSuperAdmin && state.requestedByUserId === actorUserId && <p className="text-sm">A different authorised administrator must approve this request.</p>}
    {canManage && (canRequest || canApprove || canRevoke) && <fieldset disabled={busy} className="space-y-2">
      <legend className="sr-only">{title} activation actions</legend>
      <label htmlFor={fieldId} className="block text-sm font-medium">Request or review reason</label>
      <textarea id={fieldId} rows={2} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} className="w-full rounded-lg border border-[var(--kt-border)] p-3 text-sm" />
      <div className="flex flex-wrap gap-2">
        {canRequest && isSuperAdmin && <button type="button" disabled={!validReason}
          onClick={() => void submit("REQUEST_MODULE", true)}
          className="min-h-11 rounded-lg border px-3 text-sm font-semibold disabled:opacity-50">Save and activate</button>}
        {canRequest && <button type="button" disabled={!validReason} onClick={() => void submit("REQUEST_MODULE")} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-3 text-sm font-semibold text-white disabled:opacity-50">Request activation</button>}
        {canApprove && <button type="button" disabled={!validReason} onClick={() => void submit("APPROVE")} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-3 text-sm font-semibold text-white disabled:opacity-50">Approve reviewed activation</button>}
        {canRevoke && <button type="button" disabled={!validReason} onClick={() => void submit("REVOKE")} className="min-h-11 rounded-lg border border-[var(--kt-border)] px-3 text-sm font-semibold disabled:opacity-50">Revoke activation</button>}
      </div>
    </fieldset>}
    {!canManage && <p className="text-sm">A readiness manager can request or review activation.</p>}
    {message && <p role="status" className="text-sm font-medium">{message}</p>}
  </section>;
}
