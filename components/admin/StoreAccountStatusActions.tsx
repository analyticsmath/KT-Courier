"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { StoreStatus } from "@/types/db";

type ActionableStatus = "ACTIVE" | "SUSPENDED" | "DISABLED";
export function StoreAccountStatusActions({ storeId, status, expectedUpdatedAt, summaryLabel = "Manage store" }: { storeId: string; status: StoreStatus; expectedUpdatedAt: string; summaryLabel?: string }) {
  const router = useRouter();
  const pending = useRef(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  if (status === "PENDING") return null;
  const actions: { status: ActionableStatus; label: string }[] = status === "ACTIVE"
    ? [{ status: "SUSPENDED", label: "Suspend store" }, { status: "DISABLED", label: "Disable store" }]
    : [{ status: "ACTIVE", label: "Reactivate store" }];
  const invalidReason = (status === "ACTIVE" || !!reason.trim()) && reason.trim().length < 12;
  async function change(next: ActionableStatus) {
    if (pending.current || invalidReason || stale || notice) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}/status`, {
        method: "PATCH", signal: AbortSignal.timeout(25_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next, expectedStatus: status, expectedUpdatedAt, reason: reason.trim() || undefined }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 409) setStale(true);
      if (!response.ok) throw new Error(data.error ?? "Store status change failed.");
      if (data.id !== storeId || data.status !== next) {
        setStale(true);
        throw new Error("The change could not be confirmed. Refresh to check the current status.");
      }
      setNotice(`Store status changed to ${next.toLowerCase()}.`);
      setReason("");
      router.refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not change store status.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <details className="min-w-40 text-sm">
    <summary className="cursor-pointer rounded-md border px-3 py-2 font-medium">{summaryLabel}</summary>
    <div className="mt-2 space-y-2">
      <label className="block"><span className="block text-xs">Status change reason</span>
        <textarea aria-label="Store status reason" className="mt-1 min-h-20 w-full rounded-md border p-2" disabled={busy || stale || !!notice} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} placeholder="Non-payment, policy breach, or reason for reinstatement" />
      </label>
      <p className="text-xs">Provide at least 12 characters to suspend or disable a store. The reason will be recorded and shown to the business owner on their restricted-account page. Reinstating an account does not bypass public shop checkout certification.</p>
      {status !== "ACTIVE" && invalidReason && <p role="status">Leave the reason blank or enter at least 12 characters.</p>}
      {stale && <button type="button" className="underline" onClick={() => window.location.reload()}>Refresh store</button>}
      {actions.map(action => <button key={action.status} type="button" className="mr-2 rounded-md border px-3 py-2 text-xs font-semibold disabled:opacity-50" disabled={busy || stale || !!notice || invalidReason} onClick={() => void change(action.status)}>{busy ? "Saving…" : action.label}</button>)}
      {error ? <p role="alert" className="text-red-700">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
    </div>
  </details>;
}
