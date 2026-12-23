"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
export function CourierCollectionReschedule({ orderId, scheduledFor }: { orderId: string; scheduledFor: string }) {
  const router = useRouter();
  const [slot, setSlot] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setMessage("");
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/collection-slot`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scheduledFor: slot + ":00+02:00", expectedScheduledFor: new Date(scheduledFor).toISOString(), reason }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not reschedule collection.");
      setMessage(result.waybillRevision
        ? `Collection updated. Replace earlier printouts with waybill revision ${result.waybillRevision}.`
        : "Collection updated. The original payment terms still apply."); setSlot(""); setReason(""); router.refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not reschedule collection."); }
    finally { setBusy(false); }
  }
  return <form className="space-y-3" onSubmit={submit}>
    <p className="text-sm">Choose a new 30-minute South African collection slot. Active driver assignments must be resolved first. Payment is not changed.</p>
    <label className="block">New collection time (SAST)<input className="block rounded border p-2" type="datetime-local" step={1800} value={slot} onChange={event => setSlot(event.target.value)} required /></label>
    <label className="block">Reason<input className="block w-full rounded border p-2" value={reason} onChange={event => setReason(event.target.value)} minLength={5} maxLength={300} required /></label>
    <button type="submit" className="rounded bg-[var(--kt-brand-navy)] px-4 py-2 text-white disabled:opacity-50" disabled={busy}>{busy ? "Saving…" : "Confirm new collection slot"}</button>
    <p role="status">{message}</p>
  </form>;
}
