"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { canReviewSpecialistDelivery, SPECIALIST_DECISIONS, type SpecialistDecision } from "@/lib/validation/contact";
import { Button } from "@/components/ui/Button";

export function SpecialistDeliveryReview({ id, current, version }: { id: string; current: SpecialistDecision | null; version: number }) {
  const router = useRouter();
  const [decision, setDecision] = useState<SpecialistDecision | "">("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices = (Object.keys(SPECIALIST_DECISIONS) as SpecialistDecision[]).filter(next => canReviewSpecialistDelivery(current, next));
  if (choices.length === 0) return <p>This review is closed. Any revised request requires a new review.</p>;

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!decision || busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/contact-messages/${id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ review: { decision, version, note } }),
      });
      const result = await response.json();
      if (!response.ok) { setError(result.error || "Could not record the review."); return; }
      setNote("");
      setDecision("");
      router.refresh();
    } catch {
      setError("Unable to save the decision. Refresh before retrying.");
    } finally { setBusy(false); }
  }

  return <form className="space-y-3" onSubmit={submit}>
    <p className="text-sm">Check route, capacity, vehicle, handling, permissions, availability and applicable restrictions. Record a decision for the individual request; it cannot generate a collection or payment. Contact the requester through the approved support channel with the reviewed outcome and any quotation.</p>
    <label className="block font-semibold text-sm" htmlFor="specialist-decision">Decision</label>
    <select id="specialist-decision" className="w-full rounded-lg border p-2" value={decision} onChange={event => setDecision(event.target.value as SpecialistDecision)} required disabled={busy}>
      <option value="">Choose decision</option>
      {choices.map(value => <option key={value} value={value}>{SPECIALIST_DECISIONS[value]}</option>)}
    </select>
    <label className="block font-semibold text-sm" htmlFor="specialist-review-note">Reason and reviewed requirements / quote reference</label>
    <textarea className="w-full rounded-lg border p-2" id="specialist-review-note" minLength={10} maxLength={2000} required rows={4} value={note} onChange={event => setNote(event.target.value)} disabled={busy} />
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <Button type="submit" disabled={!decision || note.trim().length < 10 || busy}>{busy ? "Saving…" : "Record decision"}</Button>
  </form>;
}
