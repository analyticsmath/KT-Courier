"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { StoreApplicationFollowUp } from "@/lib/admin/store-application-follow-up";
import { Button } from "@/components/ui/Button";

const labels = { NOT_CONTACTED: "Not contacted", CONTACTED: "Contacted", AWAITING_OWNER: "Awaiting owner action", FOLLOW_UP_REQUIRED: "Follow up again", READY_FOR_REVIEW: "Ready for administrator review" } as const;
const correctionItems = { CONTACT: "Contact details", HOURS: "Trading and collection hours", PICKUP: "Collection address and map pin" } as const;
export function StoreApplicationFollowUpPanel({ storeId, current, canUpdate, canRequest, actorId, isSuperAdmin }: { storeId: string; current: StoreApplicationFollowUp; canUpdate: boolean; canRequest: boolean; actorId: string; isSuperAdmin: boolean }) {
  const router = useRouter();
  const [status, setStatus] = useState<keyof typeof labels>(current.contactStatus);
  const [channel, setChannel] = useState("EMAIL");
  const [items, setItems] = useState(current.requestedItems ?? []);
  const [nextContactDate, setNextContactDate] = useState(current.nextContactDate ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [lastEventId, setLastEventId] = useState(current.lastEventId);
  const canAssign = !current.assignedToUserId || current.assignedToUserId === actorId || isSuperAdmin;
  async function save(action: "CLAIM" | "RELEASE" | "CONTACT" | "REQUEST_CORRECTION") {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const schedule = { nextContactDate: nextContactDate || null };
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ onboardingFollowUp: { action, expectedEventId: lastEventId, ...(action === "CONTACT" ? { status, channel, note, ...schedule } : action === "REQUEST_CORRECTION" ? { items, ...schedule } : {}) } }) });
      const result = await response.json() as { error?: string; lastEventId?: string };
      if (!response.ok || !result.lastEventId) { setError(result.error ?? "Could not save the follow-up record."); return; }
      setLastEventId(result.lastEventId); setMessage(action === "REQUEST_CORRECTION" ? "Correction requested on the owner dashboard." : "Follow-up recorded."); setNote(""); router.refresh();
    } catch { setError("Could not save this follow-up. Check your connection and retry."); }
    finally { setBusy(false); }
  }
  return <div className="space-y-4">
    <p>Assigned to: <strong>{current.assignedToName ?? "Unassigned"}</strong>{current.assignedToUserId && !current.assigneeActive ? " (not active)" : ""}</p>
    <p>Owner contact: <strong>{labels[current.contactStatus]}</strong>. This is a follow-up record, not a store approval.</p>
    {current.nextContactDate && <p>Next contact on <time dateTime={current.nextContactDate}>{current.nextContactDate}</time> SAST</p>}
    {canUpdate && <fieldset disabled={busy} className="space-y-3">
      {canAssign && <div className="flex flex-wrap gap-2">{current.assignedToUserId !== actorId && <Button type="button" onClick={() => void save("CLAIM")}>Assign to me</Button>}{current.assignedToUserId && <Button type="button" onClick={() => void save("RELEASE")}>Release assignment</Button>}</div>}
      <label className="block text-sm">Next contact date (SAST, optional)
        <input className="block border rounded p-2" type="date" value={nextContactDate} onChange={e => setNextContactDate(e.target.value)} />
      </label>
      <p className="text-sm">Record contact or request a correction to save this date. Check Follow-up due in the store readiness census. An owner submission clears the reminder.</p>
      {canRequest && <fieldset className="space-y-2">
        <legend className="font-medium">Which sections should the owner review?</legend>
        {(Object.keys(correctionItems) as (keyof typeof correctionItems)[]).map(key =>
          <label key={key} className="flex items-center gap-2 py-1 text-sm">
            <input type="checkbox" checked={items.includes(key)} onChange={event => {
              const checked = event.target.checked;
              setItems(selected => checked ? [...selected, key] : selected.filter(item => item !== key));
            }} />
            {correctionItems[key]}
          </label>)}
        <p className="text-sm">The owner will see only the selected sections on their dashboard. Contact notes stay private.</p>
        <Button type="button" disabled={!items.length} onClick={() => void save("REQUEST_CORRECTION")}>
          {current.requestedItem ? "Update correction request" : "Request corrections"}
        </Button>
      </fieldset>}
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); void save("CONTACT"); }}>
        <label className="block text-sm">Contact outcome<select className="block border rounded p-2" value={status} onChange={e => setStatus(e.target.value as keyof typeof labels)}>{Object.entries(labels).map(([value,label]) => <option disabled={Boolean(current.requestedItem) && value === "READY_FOR_REVIEW"} key={value} value={value}>{label}</option>)}</select></label>
        <label className="block text-sm">Channel<select className="block border rounded p-2" value={channel} onChange={e => setChannel(e.target.value)}>{["EMAIL","PHONE","DASHBOARD","OTHER"].map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <label className="block text-sm">Follow-up note<textarea className="block w-full rounded border p-2" required minLength={3} maxLength={500} value={note} onChange={e => setNote(e.target.value)} placeholder="What the owner needs to do next (no identity numbers, credentials or financial details)" /></label>
        <Button type="submit" disabled={note.trim().length < 3}>Record contact</Button>
      </form>
    </fieldset>}
    {message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
    <h3 className="font-semibold">Recent follow-up history</h3>
    {current.history.length ? <ul className="space-y-2">{current.history.map(event => <li className="border-t pt-2 text-sm" key={event.id}><strong>{event.action}</strong> · {event.actorName} · {new Date(event.createdAt).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })} SAST{event.nextContactDate && <p>Next contact on {event.nextContactDate} SAST</p>}{event.requestedItems && <p>Awaiting updates to {event.requestedItems.map(item => correctionItems[item]).join(", ")}</p>}{event.note && <p>{event.channel}: {labels[event.contactStatus]} — {event.note}</p>}</li>)}</ul> : <p className="text-sm">No follow-up recorded yet.</p>}
  </div>;
}
