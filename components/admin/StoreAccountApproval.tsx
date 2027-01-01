"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

export function StoreAccountApproval({ storeId, expectedUpdatedAt }: { storeId: string; expectedUpdatedAt: string }) {
  const router = useRouter();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [message, setMessage] = useState("");
  const trimmedReason = reason.trim();
  const reasonReady = trimmedReason.length >= 12;

  async function approve() {
    if (pending.current || !reviewed || stale || message) return;
    if (!reasonReady) {
      setError("Enter a truthful review statement of at least 12 characters before approving.");
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}/status`, {
        method: "PATCH", signal: AbortSignal.timeout(25_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "ACTIVE", expectedStatus: "PENDING", expectedUpdatedAt, reason: trimmedReason }),
      });
      const reply = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 409) setStale(true);
        setError(reply.error ?? "Business account approval could not be recorded.");
        return;
      }
      if (reply.id !== storeId || reply.status !== "ACTIVE") throw new Error("Unconfirmed account update");
      setMessage("Business account approved. Public shop listing stays closed until seller identity, pickup readiness, catalog approval, and checkout capability certification pass.");
      router.refresh();
    } catch {
      setError("Approval could not be confirmed. Refresh the store list before retrying.");
      setStale(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {error ? <p role="alert" className="text-sm font-medium text-red-700">{error}</p> : null}
      {stale && <Button type="button" variant="secondary" onClick={() => window.location.reload()}>Refresh store</Button>}
      {message ? <p role="status" aria-live="polite" className="text-sm font-medium">{message}</p> : null}
      <label className="block text-sm">
        <span className="block text-xs font-medium">Review statement (required)</span>
        <input
          type="text"
          disabled={busy || stale || !!message}
          required
          minLength={12}
          maxLength={500}
          placeholder="Record the specific owner, registration, and contact details verified…"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
        />
      </label>
      <label className="flex items-start gap-3 text-sm">
        <input type="checkbox" disabled={busy || stale || !!message} checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} className="mt-1" />
        <span>I have reviewed this vendor’s registration, email-verified owner account, and business contact details. This gives the vendor access to set up their shop. The store stays private until checkout is ready.</span>
      </label>
      {!reasonReady && <p className="text-sm">Enter at least 12 characters describing what you checked.</p>}
      <Button type="button" disabled={busy || stale || !!message || !reviewed || !reasonReady} onClick={() => void approve()}>
        {busy ? "Approving…" : "Approve business account"}
      </Button>
    </div>
  );
}
