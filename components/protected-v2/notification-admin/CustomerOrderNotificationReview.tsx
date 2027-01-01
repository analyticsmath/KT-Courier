"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

type Action = "APPROVE_TEMPLATE" | "PUBLISH_TEMPLATE" | "APPROVE_RECIPIENT_POLICY" | "PREPARE_ROUTE" | "APPROVE_ROUTE" | "ACTIVATE_ROUTE";
export type CustomerOrderReviewRow = { revision: string; eventType: string; recipientPolicyKey: string; label: string; recipientSummary: string; title: string; body: string; templateStatus: string; recipientPolicyStatus: string; routeStatus: string; activatedAt: string | null; actions: { action: Action; label: string }[]; publisherMustDiffer: boolean; activatorMustDiffer: boolean };
const expectedStatus: Record<Action, string> = {
  APPROVE_TEMPLATE: "APPROVED", PUBLISH_TEMPLATE: "PUBLISHED", APPROVE_RECIPIENT_POLICY: "APPROVED",
  PREPARE_ROUTE: "DRAFT", APPROVE_ROUTE: "APPROVED", ACTIVATE_ROUTE: "ACTIVE",
};

async function postReview(url: string, expected: string, body?: { action: Action; revision: string }) {
  const unconfirmed = "Could not confirm the result. Check the refreshed status before trying again.";
  const response = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(45000),
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  }).catch(() => { throw new Error(unconfirmed); });
  if (response.status === 429) throw new Error("Too many reviews in a minute. Wait a minute, then continue with the remaining items.");
  if (response.status === 401 || response.status === 403) throw new Error("Check your sign-in and review permissions before continuing.");
  const result = await response.json().catch(() => null);
  if (result?.error === "NOTIFICATION_REVIEW_CONFLICT") throw new Error("This event changed. Review the refreshed details before continuing.");
  if (response.status === 409) throw new Error("The saved configuration conflicts with this action. Check the latest template and route.");
  if (!response.ok || result?.data?.status !== expected) throw new Error(unconfirmed);
}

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
  const pending = useRef(false);
  const stop = useRef(false);
  function begin(key: string) {
    if (pending.current || refreshing) return false;
    pending.current = true;
    stop.current = false;
    setBusy(key); setError(""); setMessage("");
    return true;
  }
  function finish() {
    startTransition(() => router.refresh());
    pending.current = false;
    setBusy(null);
  }
  async function review(targets: CustomerOrderReviewRow[], action: Action, batch: boolean) {
    if (locked || !targets.length || !begin(batch ? "batch" : targets[0].eventType + ":" + action)) return;
    let saved = 0;
    try {
      for (const row of targets) {
        if (stop.current) break;
        if (batch) setMessage(`Reviewing ${row.label} · ${saved} of ${targets.length} saved`);
        await postReview(`/api/admin/notifications/customer-orders/${encodeURIComponent(row.eventType)}`, expectedStatus[action], { action, revision: row.revision });
        saved++;
      }
      if (!batch) setMessage(`Saved ${expectedStatus[action].toLowerCase()}.`);
    } catch (failure) {
      setError(`${targets[saved].label} — ${failure instanceof Error ? failure.message : "Check the current review status."}`);
    } finally {
      if (batch) setMessage(`${saved} of ${targets.length} eligible ${batchUnit} saved.${saved < targets.length ? " Review stopped." : ""}`);
      finish();
    }
  }
  async function prepareDrafts() {
    if (!canPrepareDrafts || !begin("prepare")) return;
    try {
      await postReview("/api/admin/notifications/customer-orders/prepare", "DRAFTS_PREPARED");
      setMessage("Drafts prepared. Review the outstanding approvals below. No messages were sent.");
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Draft preparation failed."); }
    finally { finish(); }
  }
  return <div className="space-y-6">
    {canPrepareDrafts && <button type="button" disabled={Boolean(busy) || refreshing} onClick={prepareDrafts} className="rounded-lg border border-[var(--eo-border)] px-4 py-2 disabled:opacity-50">{busy === "prepare" ? "Preparing…" : "Prepare missing or updated notification drafts"}</button>}
    {!locked && <section aria-label="Bulk notification review" className="rounded-xl border border-[var(--eo-border)] p-4 space-y-3">
      <h2 className="font-semibold">Review eligible events together</h2>
      <p className="text-sm">Review the copy and recipient policy below before applying a step. Super Admins can approve and publish each event. Other approvers need a second administrator to publish.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">Review step
          <select disabled={Boolean(busy) || refreshing} value={batchAction} onChange={event => setBatchAction(event.target.value as Action)} className="rounded-md border border-[var(--eo-border)] p-2">
            {(["APPROVE_RECIPIENT_POLICY", "APPROVE_TEMPLATE", "PUBLISH_TEMPLATE", "PREPARE_ROUTE", "APPROVE_ROUTE", "ACTIVATE_ROUTE"] as const).map(action => <option key={action} value={action}>{action.replaceAll("_", " ").toLowerCase()}</option>)}
          </select>
        </label>
        <button type="button" disabled={!batchTargets.length || Boolean(busy) || refreshing} onClick={() => void review(batchTargets, batchAction, true)} className="rounded-md border border-[var(--eo-border)] p-2 disabled:opacity-50">{busy === "batch" ? "Saving reviews…" : `Apply to ${batchTargets.length} eligible ${batchUnit}`}</button>
        {busy === "batch" && <button type="button" className="rounded-md border p-2" onClick={() => { stop.current = true; }}>Stop after this review</button>}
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
      <div className="flex flex-wrap gap-3">{row.actions.map(({ action, label }) => <button key={action} type="button" disabled={locked || Boolean(busy) || refreshing} onClick={() => void review([row], action, false)} className="rounded-lg border border-[var(--eo-border)] px-4 py-2 disabled:opacity-50">{busy === `${row.eventType}:${action}` ? "Saving…" : label}</button>)}</div>
    </section>)}
  </div>;
}
