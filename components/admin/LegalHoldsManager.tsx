"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { HOLD_SUBJECT_TYPES, HOLD_SUBJECT_REFERENCE_HINT, type HoldSubjectType } from "@/lib/retention/hold-subjects";

interface HoldRow { id: string; subjectType: string; subjectReference: string; reasonCode: string; createdAt: string; updatedAt: string; releasedAt: string | null; expiresAt: string | null }
const inputClass = "w-full rounded-lg border border-[--kt-border] bg-[--kt-surface] px-3 py-2 text-sm";
const reasons = ["OPEN_DISPUTE", "LEGAL_REQUEST", "SECURITY_INVESTIGATION", "FINANCIAL_RECONCILIATION", "PRIVACY_REQUEST", "OTHER_REVIEWED_OBLIGATION"] as const;
export function LegalHoldsManager({ initialHolds, initialLoadFailed, canManage, evaluatedAt: initialEvaluatedAt }: { initialHolds: HoldRow[]; initialLoadFailed: boolean; canManage: boolean; evaluatedAt: string }) {
  const [holds, setHolds] = useState(initialHolds);
  const [evaluatedAt, setEvaluatedAt] = useState(initialEvaluatedAt);
  const [failed, setFailed] = useState(initialLoadFailed);
  const [subjectType, setSubjectType] = useState<HoldSubjectType>("Order");
  const [subjectReference, setSubjectReference] = useState("");
  const [reasonCode, setReasonCode] = useState<(typeof reasons)[number]>("OPEN_DISPUTE");
  const [releaseTarget, setReleaseTarget] = useState<HoldRow | null>(null);
  const [releaseReference, setReleaseReference] = useState("");
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function refresh() {
    const response = await fetch("/api/admin/legal-holds", { cache: "no-store" });
    const body = await response.json();
    if (!response.ok || !Array.isArray(body.data)) { setFailed(true); throw new Error(body.error ?? "Could not load legal holds."); }
    setHolds(body.data); setFailed(false); setEvaluatedAt(new Date().toISOString());
  }
  async function action(work: () => Promise<void>) {
    setBusy(true); setNotice(""); setError("");
    try { await work(); }
    catch (err) { setError(err instanceof Error ? err.message : "The operation could not be completed."); }
    finally { setBusy(false); }
  }
  function create(event: FormEvent) {
    event.preventDefault();
    void action(async () => {
      const response = await fetch("/api/admin/legal-holds", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subjectType, subjectReference: subjectReference.trim(), reasonCode }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Could not record the hold.");
      setSubjectReference(""); setNotice("Preservation hold recorded."); await refresh();
    });
  }
  function release(event: FormEvent) {
    event.preventDefault();
    if (!releaseTarget || !confirmRelease) return;
    void action(async () => {
      const response = await fetch(`/api/admin/legal-holds/${encodeURIComponent(releaseTarget.subjectType)}/${encodeURIComponent(releaseTarget.subjectReference)}/release`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedUpdatedAt: releaseTarget.updatedAt, releaseReference: releaseReference.trim(), confirmRelease: true }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Could not release the hold.");
      setReleaseTarget(null); setNotice("Hold released. No record was deleted."); await refresh();
    });
  }
  function selectHold(hold: HoldRow) { setReleaseTarget(hold); setReleaseReference(""); setConfirmRelease(false); setNotice(""); setError(""); }
  return <div className="space-y-5">
    {canManage && <form onSubmit={create} className="space-y-3 rounded-xl border border-[--kt-border] bg-[--kt-surface] p-5">
      <h2 className="font-semibold">Create preservation hold</h2>
      <div className="grid gap-3 md:grid-cols-3">
        <label className="space-y-1 text-sm"><span>Resource type</span><select className={inputClass} value={subjectType} onChange={e => { setSubjectType(e.target.value as HoldSubjectType); setSubjectReference(""); }}>{HOLD_SUBJECT_TYPES.map(type => <option key={type}>{type}</option>)}</select></label>
        <label className="space-y-1 text-sm"><span>Resource reference</span><input className={inputClass} required maxLength={160} placeholder={HOLD_SUBJECT_REFERENCE_HINT[subjectType]} value={subjectReference} onChange={e => setSubjectReference(e.target.value)} /></label>
        <label className="space-y-1 text-sm"><span>Reason</span><select className={inputClass} value={reasonCode} onChange={e => setReasonCode(e.target.value as typeof reasonCode)}>{reasons.map(reason => <option key={reason} value={reason}>{reason.replaceAll("_", " ")}</option>)}</select></label>
      </div>
      <p className="text-xs text-[--kt-text-muted]">Use the exact ID or supported reference from the relevant admin record. Do not enter identity numbers, email addresses or personal details.</p>
      <Button type="submit" disabled={busy || !subjectReference.trim()}>Create hold</Button>
    </form>}
    {releaseTarget && canManage && <form onSubmit={release} className="space-y-3 rounded-xl border border-amber-300 bg-[--kt-surface] p-5">
      <h2 className="font-semibold">Release hold for {releaseTarget.subjectType} · {releaseTarget.subjectReference}</h2>
      <label className="block space-y-1 text-sm"><span>Authorized release decision reference</span><input required minLength={3} maxLength={160} className={inputClass} value={releaseReference} onChange={e => setReleaseReference(e.target.value)} placeholder="Decision or case reference" /></label>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmRelease} onChange={e => setConfirmRelease(e.target.checked)} /><span>I confirmed that the preservation obligation has ended and this release has been authorized. Other holds may still apply.</span></label>
      <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || !confirmRelease || releaseReference.trim().length < 3}>Confirm release</Button><Button type="button" variant="secondary" onClick={() => setReleaseTarget(null)}>Keep hold</Button></div>
    </form>}
    {(failed || error) && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error || "Hold records could not be loaded. An empty list is not a verified absence of holds."}</p>}
    {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
    <div className="flex justify-between items-center"><h2 className="font-semibold">Preservation records (latest 200)</h2><Button variant="secondary" disabled={busy} onClick={() => action(refresh)}>Refresh</Button></div>
    <div className="overflow-x-auto rounded-xl border border-[--kt-border] bg-[--kt-surface]">
      <table className="min-w-full text-sm text-left"><thead className="bg-[--kt-surface-muted]"><tr>{["Resource", "Reference", "Reason", "Status", "Last updated", "Actions"].map(label => <th className="p-3" key={label}>{label}</th>)}</tr></thead><tbody className="divide-y divide-[--kt-border]">
        {!holds.length && <tr><td colSpan={6} className="p-6 text-center text-[--kt-text-muted]">{failed ? "Records unavailable" : "No preservation holds recorded."}</td></tr>}
        {holds.map(hold => <tr key={hold.id}><td className="p-3">{hold.subjectType}</td><td className="p-3 font-mono text-xs">{hold.subjectReference}</td><td className="p-3">{hold.reasonCode}</td><td className="p-3">{hold.releasedAt ? "Released" : hold.expiresAt && Date.parse(hold.expiresAt) <= Date.parse(evaluatedAt) ? "Expired" : "Active"}</td><td className="p-3">{new Date(hold.updatedAt).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })}</td><td className="p-3">{canManage && !hold.releasedAt && <Button size="sm" variant="secondary" disabled={busy} onClick={() => selectHold(hold)}>Review release</Button>}</td></tr>)}
      </tbody></table>
    </div>
  </div>;
}
