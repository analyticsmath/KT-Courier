"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

type Action = "APPROVE_TEMPLATE" | "PUBLISH_TEMPLATE" | "APPROVE_RECIPIENT_POLICY" | "PREPARE_ROUTE" | "APPROVE_ROUTE" | "ACTIVATE_ROUTE";
export type CustomerOrderReviewRow = { revision: string; eventType: string; recipientPolicyKey: string; label: string; recipientSummary: string; title: string; body: string; templateStatus: string; recipientPolicyStatus: string; routeStatus: string; activatedAt: string | null; actions: { action: Action; label: string }[]; publisherMustDiffer: boolean; activatorMustDiffer: boolean };
const formatActivationTime = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "an unknown time";
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")} ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
};

export function CustomerOrderNotificationReview({ rows, locked, canPrepareDrafts = false }: { rows: CustomerOrderReviewRow[]; locked: boolean; canPrepareDrafts?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, startTransition] = useTransition();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [batchAction, setBatchAction] = useState<Action>("PREPARE_ROUTE");
  const eligibleRows = rows.filter(row => row.actions.some(action => action.action === batchAction));
  const batchTargets = batchAction === "APPROVE_RECIPIENT_POLICY"
    ? [...new Map(eligibleRows.map(row => [row.recipientPolicyKey, row])).values()] : eligibleRows;
  const batchUnit = batchAction === "APPROVE_RECIPIENT_POLICY" ? "recipient policies" : "events";
  async function saveReview(eventType: string, action: Action) {
    const revision = rows.find(row => row.eventType === eventType)?.revision;
    const response = await fetch(`/api/admin/notifications/customer-orders/${encodeURIComponent(eventType)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, revision }) });
    const result = await response.json();
    if (result.error === "NOTIFICATION_REVIEW_CONFLICT") {
      startTransition(() => router.refresh());
      throw new Error("This event changed while you were reviewing it. Check the refreshed details before trying again.");
    }
    if (!response.ok) throw new Error(result.error || "The review action could not be completed.");
    return String(result.data.status);
  }
  async function reviewBatch() {
    if (locked || !batchTargets.length || busy || refreshing) return;
    setBusy("batch"); setError(""); setMessage("");
    let saved = 0;
    const failed: string[] = [];
    // One explicit stage at a time; each existing API request rechecks
    // permissions, current evidence and separation of reviewer duties.
    for (const row of batchTargets) {
      try { await saveReview(row.eventType, batchAction); saved++; }
      catch (failure) { failed.push(`${row.label}: ${failure instanceof Error ? failure.message : "Review failed"}`); }
    }
    setMessage(`${saved} of ${batchTargets.length} eligible ${batchUnit} reviews saved.`);
    if (failed.length) setError(failed.join("; "));
    startTransition(() => router.refresh()); setBusy(null);
  }
  async function act(eventType: string, action: Action) {
    setBusy(`${eventType}:${action}`); setError(""); setMessage("");
    try {
      const status = await saveReview(eventType, action);
      setMessage(`Saved: ${status.replaceAll("_", " ").toLowerCase()}.`);
      startTransition(() => router.refresh());
    } catch (failure) { setError(failure instanceof Error ? failure.message : "The review action could not be completed."); }
    finally { setBusy(null); }
  }
  async function prepareDrafts() {
    setBusy("prepare"); setError(""); setMessage("");
    try {
      const response = await fetch("/api/admin/notifications/customer-orders/prepare", { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Draft preparation failed.");
      setMessage("Missing template drafts and eligible route drafts prepared. Independent review, publication and activation are still required.");
      startTransition(() => router.refresh());
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Draft preparation failed."); }
    finally { setBusy(null); }
  }
  return <div className="space-y-6">
    {canPrepareDrafts && <button type="button" disabled={Boolean(busy) || refreshing} onClick={prepareDrafts} className="rounded-lg border border-[var(--eo-border)] px-4 py-2 disabled:opacity-50">{busy === "prepare" ? "Preparing…" : "Prepare missing or updated notification drafts"}</button>}
    {!locked && <section aria-label="Bulk notification review" className="rounded-xl border border-[var(--eo-border)] p-4 space-y-3">
      <h2 className="font-semibold">Review eligible events together</h2>
      <p className="text-sm">Review the copy and recipient policy below before applying a step. Each event is checked separately, and publication or activation still requires a different administrator from the approver.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">Review step
          <select value={batchAction} onChange={event => setBatchAction(event.target.value as Action)} className="rounded-md border border-[var(--eo-border)] p-2">
            {(["APPROVE_RECIPIENT_POLICY", "APPROVE_TEMPLATE", "PUBLISH_TEMPLATE", "PREPARE_ROUTE", "APPROVE_ROUTE", "ACTIVATE_ROUTE"] as const).map(action => <option key={action} value={action}>{action.replaceAll("_", " ").toLowerCase()}</option>)}
          </select>
        </label>
        <button type="button" disabled={!batchTargets.length || Boolean(busy) || refreshing} onClick={reviewBatch} className="rounded-md border border-[var(--eo-border)] p-2 disabled:opacity-50">{busy === "batch" ? "Saving reviews…" : `Apply to ${batchTargets.length} eligible ${batchUnit}`}</button>
      </div>
      {batchTargets.length > 0 && <details className="text-sm"><summary>Review targets included in this step</summary><ul className="list-disc pl-5">{batchTargets.map(row => <li key={row.eventType}>{row.label}</li>)}</ul></details>}
    </section>}
    {locked && <p role="status">Notification publication is locked pending provider validation.</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <p role="status" aria-live="polite">{message}</p>
    {rows.map((row) => <section key={row.eventType} aria-label={row.label} className="rounded-xl border border-[var(--eo-border)] p-5 space-y-4">
      <h2 className="text-xl font-semibold">{row.label}</h2>
      <div><p className="font-medium">{row.title || "Template not prepared"}</p><p className="whitespace-pre-wrap">{row.body}</p></div>
      <p>Template: {row.templateStatus.replaceAll("_", " ")} · Recipient policy: {row.recipientPolicyStatus} · Route: {row.routeStatus}</p>
      <p className="text-sm">Recipient: {row.recipientSummary} Channels: account inbox where available and verified email. Email preferences and quiet hours apply.</p>
      {row.activatedAt && <p className="text-sm">Current route activated on {formatActivationTime(row.activatedAt)}.</p>}
      {row.publisherMustDiffer && <p>A different administrator must publish this approved template.</p>}
      {row.activatorMustDiffer && <p>A different administrator must activate this approved route.</p>}
      <div className="flex flex-wrap gap-3">{row.actions.map(({ action, label }) => <button key={action} type="button" disabled={locked || Boolean(busy) || refreshing} onClick={() => act(row.eventType, action)} className="rounded-lg border border-[var(--eo-border)] px-4 py-2 disabled:opacity-50">{busy === `${row.eventType}:${action}` ? "Saving…" : label}</button>)}</div>
    </section>)}
  </div>;
}
