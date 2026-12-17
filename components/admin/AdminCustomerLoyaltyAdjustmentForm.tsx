"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export function AdminCustomerLoyaltyAdjustmentForm({ customerUserId }: { customerUserId: string }) {
  const router = useRouter();
  const [deltaPoints, setDelta] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const operation = useRef<{ fingerprint: string; id: string } | null>(null);
  const inFlight = useRef(false);
  const valid = /^-?[1-9]\d{0,8}$/.test(deltaPoints) && reason.trim().length >= 5;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || inFlight.current) return;
    const body = { customerUserId, deltaPoints, reason: reason.trim() };
    const fingerprint = JSON.stringify(body);
    if (!operation.current || operation.current.fingerprint !== fingerprint) {
      operation.current = { fingerprint, id: crypto.randomUUID() };
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    setReceipt("");
    try {
      const response = await fetch("/api/admin/loyalty/adjust", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, operationId: operation.current.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Adjustment not confirmed.");
      if (result.customerUserId !== customerUserId || typeof result.availablePoints !== "string" ||
          typeof result.debtPoints !== "string") {
        throw new Error("Adjustment receipt could not be verified. Retry with the same details.");
      }
      setReceipt(`${result.replayed ? "Previously recorded" : "Adjustment recorded"}. Available points: ${result.availablePoints}; points debt: ${result.debtPoints}.`);
      operation.current = null;
      setDelta("");
      setReason("");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Adjustment not confirmed. Retry with the same details.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <form onSubmit={event => void submit(event)} aria-label="Customer loyalty points adjustment" className="space-y-4">
      <p className="text-sm">Enter positive points to award or negative points to deduct. A deduction above the current balance creates points debt. Every adjustment is audited.</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm font-semibold">Points to add or remove
          <input name="deltaPoints" type="number" min={-999999999} max={999999999} step={1} required disabled={busy}
            value={deltaPoints} onChange={event => setDelta(event.target.value)}
            className="mt-2 w-full rounded-lg border border-[var(--kt-border)] bg-white p-3 text-sm" />
        </label>
        <label className="block text-sm font-semibold">Audit reason
          <textarea name="reason" minLength={5} maxLength={500} rows={3} required disabled={busy}
            value={reason} onChange={event => setReason(event.target.value)}
            className="mt-2 w-full rounded-lg border border-[var(--kt-border)] bg-white p-3 text-sm" />
        </label>
      </div>
      <button type="submit" disabled={!valid || busy} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-5 py-3 text-sm font-semibold text-white disabled:opacity-50">
        {busy ? "Recording adjustment…" : "Confirm points adjustment"}
      </button>
      {error && <p role="alert" className="text-sm text-red-700">{error} Retry with unchanged details if the outcome is uncertain.</p>}
      {receipt && <p role="status" className="text-sm font-semibold">{receipt}</p>}
    </form>
  );
}
