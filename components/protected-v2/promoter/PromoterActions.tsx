"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

const input = "w-full rounded border p-2";
const action = "rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50";

function usePromoterCommand() {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const prior = useRef<{ key: string; operationId: string } | null>(null);
  async function run(path: string, body: Record<string, unknown>, method = "POST") {
    if (inFlight.current) return false;
    inFlight.current = true; setBusy(true); setMessage("");
    try {
      const key = JSON.stringify([path, method, body]);
      if (prior.current?.key !== key) prior.current = { key, operationId: crypto.randomUUID() };
      const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, operationId: prior.current.operationId }) });
      const data = await res.json();
      if (!res.ok) { setMessage(data.error?.message ?? (typeof data.error === "string" ? data.error : "The operation was rejected. Review your account status or contact support.")); return false; }
      setMessage("Saved successfully."); prior.current = null; router.refresh(); return true;
    } catch { setMessage("Unable to submit. Retry using the same information."); return false; }
    finally { inFlight.current = false; setBusy(false); }
  }
  return { run, busy, message };
}

export function ProgrammeEnroll({ reference }: { reference: string }) {
  const { run, busy, message } = usePromoterCommand();
  return <div className="mt-4 space-y-2"><button className={action} disabled={busy} onClick={() => void run("/api/promoter/programs/" + encodeURIComponent(reference) + "/enroll", {})}>Enrol in programme</button><p role="status">{message}</p></div>;
}

export function PromoterCodeForm({ enrollments }: { enrollments: readonly { publicReference: string; name: string }[] }) {
  const { run, busy, message } = usePromoterCommand();
  const [code, setCode] = useState("");
  const [link, setLink] = useState("");
  return <div className="space-y-4">
    {!enrollments.length ? <p>No active enrolment. <Link className="underline" href="/promoter/programs">Choose a programme</Link> first.</p> : <form className="space-y-3" onSubmit={async e => {
      e.preventDefault(); const data = new FormData(e.currentTarget); const normalized = code.trim().toUpperCase();
      if (await run("/api/promoter/referral-codes", { enrollmentReference: String(data.get("enrollmentReference")), code: normalized })) {
        setLink(window.location.origin + "/r/" + encodeURIComponent(normalized)); setCode("");
      }
    }}>
      <label className="block">Programme<select className={input} required name="enrollmentReference">{enrollments.map(row => <option key={row.publicReference} value={row.publicReference}>{row.name}</option>)}</select></label>
      <label className="block">Referral code<input className={input} value={code} onChange={e => setCode(e.target.value.toUpperCase())} required pattern="[A-Z2-9]{8,24}" minLength={8} maxLength={24} /></label>
      <p className="text-sm">Use 8–24 letters or digits 2–9. Save the share link when created; the full code is not stored in recoverable form.</p>
      <button type="button" className="rounded border px-3 py-2" onClick={() => { const bytes = crypto.getRandomValues(new Uint8Array(16)); const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789"; setCode(Array.from(bytes, n => alphabet[n % 32]).join("")); }}>Generate code</button>{" "}
      <button className={action} disabled={busy} type="submit">Create referral link</button>
    </form>}
    {link && <div className="rounded border p-3"><label className="block">New share link<input readOnly className={input} value={link} onFocus={e => e.target.select()} /></label><p className="text-sm">Copy this link now and include the programme’s required promotional disclosure when sharing.</p></div>}
    <p role="status">{message}</p>
  </div>;
}

export function ArchivePromoterCode({ reference }: { reference: string }) {
  const { run, busy, message } = usePromoterCommand();
  return <div><button className="rounded border px-3 py-2" disabled={busy} onClick={() => void run("/api/promoter/referral-codes/" + encodeURIComponent(reference) + "/archive", {})}>Archive code</button><p role="status">{message}</p></div>;
}

export function PromoterProfileForm({ displayName }: { displayName: string | null }) {
  const { run, busy, message } = usePromoterCommand();
  return <form className="mt-4 space-y-3" onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void run("/api/promoter/profile", { displayName: String(data.get("displayName")) }, "PATCH"); }}>
    <label className="block">Display name<input className={input} required minLength={2} maxLength={120} name="displayName" defaultValue={displayName ?? ""} /></label>
    <button className={action} disabled={busy}>Save profile</button><p role="status">{message}</p>
  </form>;
}

export function PromoterAgreementForm({ reference }: { reference: string }) {
  const { run, busy, message } = usePromoterCommand();
  return <form className="mt-4 space-y-3" onSubmit={e => { e.preventDefault(); void run("/api/promoter/agreement", { agreementReference: reference, accepted: true }); }}>
    <label className="flex gap-2"><input type="checkbox" required /> I have read and accept this version of the promoter agreement.</label>
    <button className={action} disabled={busy}>Accept agreement</button><p role="status">{message}</p>
  </form>;
}

export function PromoterDisputeForm() {
  const { run, busy, message } = usePromoterCommand();
  return <form className="space-y-3" onSubmit={async e => { e.preventDefault(); const form = e.currentTarget; const data = new FormData(form); const reference = String(data.get("safeEvidenceReference") ?? "").trim(); if (await run("/api/promoter/disputes", { category: String(data.get("category")), promoterStatement: String(data.get("promoterStatement")), ...(reference ? { safeEvidenceReference: reference } : {}) })) form.reset(); }}>
    <label className="block">Reason<select className={input} name="category">{["MISSING_ATTRIBUTION", "MISSING_QUALIFICATION", "MISSING_EARNING", "DISPUTED_REVERSAL"].map(key => <option key={key} value={key}>{key.replaceAll("_", " ")}</option>)}</select></label>
    <label className="block">What happened?<textarea className={input} required minLength={10} maxLength={2000} name="promoterStatement" /></label>
    <label className="block">Evidence reference (optional)<input className={input} name="safeEvidenceReference" pattern="[A-Za-z0-9._:\-]{6,160}" maxLength={160} /></label>
    <button className={action} disabled={busy}>Submit dispute</button><p role="status">{message}</p>
  </form>;
}
