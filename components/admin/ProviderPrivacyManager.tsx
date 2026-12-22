"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { PROVIDER_METADATA_FIELDS, PROVIDER_REVIEW_TRANSITIONS, PROVIDER_TRANSFER_DECISIONS, type ProviderGovernanceMetadata, type ProviderGovernanceView } from "@/lib/privacy/provider-governance-contract";

const inputClass = "w-full rounded-lg border border-[--kt-border] bg-[--kt-surface] px-3 py-2 text-sm text-[--kt-text]";
const panelClass = "rounded-xl border border-[--kt-border] bg-[--kt-surface] p-5";
const fieldLabels: Record<typeof PROVIDER_METADATA_FIELDS[number], string> = {
  region: "Processing and hosting region", transferDecision: "Transfer assessment", transferReference: "Transfer evidence reference",
  lawfulBasisReference: "Applicable basis reference", retentionReference: "Retention policy reference",
  accessRule: "Access and confidentiality rule", permittedRecipients: "Permitted recipient categories",
};
type Draft = { providerCode: string; providerCategory: string; servicePurpose: string; processingRole: string; documentationReference: string; safeNotes: string; regionMetadata: ProviderGovernanceMetadata; sensitiveDataClassIds: string[] };
const blank = (): Draft => ({ providerCode: "", providerCategory: "", servicePurpose: "", processingRole: "", documentationReference: "", safeNotes: "", regionMetadata: { transferDecision: "REVIEW_REQUIRED" }, sensitiveDataClassIds: [] });
const titleStatus = (value: string) => value.replaceAll("_", " ").toLowerCase();
const errors: Record<string, string> = {
  PROVIDER_REVIEW_EVIDENCE_INCOMPLETE: "Complete the missing evidence in a new draft before approval.",
  PROVIDER_INDEPENDENT_REVIEW_REQUIRED: "A different authorized reviewer is required.",
  PROVIDER_NEW_VERSION_REQUIRED: "This version is no longer editable. Create a new version.",
  PROVIDER_REVIEW_STALE_VERSION: "This record has changed or has a newer version. Refresh and review the new evidence.",
  PROVIDER_METADATA_UNSAFE: "Use safe policy references only, not personal details or credentials.",
  PROVIDER_REVIEW_ATTESTATION_REQUIRED: "Confirm that you independently reviewed the supporting references.",
};
async function requestJson(path: string, options?: RequestInit) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error) throw new Error(errors[body.error] ?? body.error ?? "The request could not be completed.");
  return body;
}

type Props = { initialRecords: ProviderGovernanceView[]; classes: { id: string; code: string }[]; canManage: boolean; canReview: boolean; canManageClasses: boolean; actorUserId: string; initialLoadFailed: boolean };
export function ProviderPrivacyManager({ initialRecords, classes, canManage, canReview, canManageClasses, actorUserId, initialLoadFailed }: Props) {
  const [records, setRecords] = useState(initialRecords);
  const [draft, setDraft] = useState<Draft>(blank);
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState("");
  const [loadFailed, setLoadFailed] = useState(initialLoadFailed);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<{ record: ProviderGovernanceView; nextStatus: string; note: string; attested: boolean; operationId: string } | null>(null);
  async function refresh(code = search) {
    try {
      const result = await requestJson("/api/admin/provider-privacy" + (code.trim() ? `?providerCode=${encodeURIComponent(code.trim())}` : ""));
      if (!Array.isArray(result.data)) throw new Error("Records could not be loaded.");
      setRecords(result.data); setLoadFailed(initialLoadFailed);
    } catch (e) { setLoadFailed(true); throw e; }
  }
  async function filter(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try { await refresh(); } catch (e) { setError(e instanceof Error ? e.message : "Search failed."); } finally { setBusy(false); }
  }
  function reuse(row: ProviderGovernanceView) {
    setDraft({
      providerCode: row.providerCode, providerCategory: row.providerCategory, servicePurpose: row.servicePurpose, processingRole: row.processingRole,
      documentationReference: row.documentationReference ?? "", safeNotes: row.safeNotes ?? "", regionMetadata: { ...row.regionMetadata },
      sensitiveDataClassIds: row.dataClasses.filter(item => classes.some(c => c.id === item.id)).map(item => item.id),
    });
    setEditing(true); setError(""); setMessage("");
  }
  async function create(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      await requestJson("/api/admin/provider-privacy", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
      setMessage("Draft saved. Independent review is required."); setEditing(false); setDraft(blank()); setSearch(draft.providerCode);
      await refresh(draft.providerCode);
    } catch (e) { setError(e instanceof Error ? e.message : "Draft creation failed."); } finally { setBusy(false); }
  }
  async function submitReview(event: FormEvent) {
    event.preventDefault(); if (!review) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const { record, nextStatus, note, attested, operationId } = review;
      await requestJson(`/api/admin/provider-privacy/${encodeURIComponent(record.publicReference)}/review`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nextStatus, safeNote: note.trim(), attested, operationId, expectedUpdatedAt: record.updatedAt, expectedClassRevision: record.classRevision }),
      });
      setReview(null); setMessage("Review decision recorded."); await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Review could not be recorded."); } finally { setBusy(false); }
  }
  return <div className="space-y-4">
    <section className={panelClass}>
      <p className="text-sm text-[--kt-text-muted]">Use policy titles or internal reference numbers only. Do not enter credentials, personal identifiers, bank details or copies of documents. A reviewed provider record is evidence, not commercial launch authorization.</p>
      {canManageClasses && <Link className="mt-2 inline-block text-sm font-medium underline" href="/admin/sensitive-data-classes">Manage sensitive-data classifications</Link>}
      {canManage && <div className="mt-4"><button type="button" className="rounded-lg border px-4 py-2 text-sm" disabled={busy} onClick={() => { setDraft(blank()); setEditing(!editing); }}>{editing ? "Close draft" : "New provider version"}</button></div>}
    </section>
    {error && <p role="alert" className="rounded-lg border border-red-500 p-3 text-sm">{error}</p>}
    {message && <p role="status" className="rounded-lg border p-3 text-sm">{message}</p>}
    {loadFailed && <p role="alert" className="rounded-lg border p-3 text-sm">The register or classification inventory could not be loaded. Reload this page before recording new evidence.</p>}
    {canManage && editing && !loadFailed && <form onSubmit={create} className={`${panelClass} space-y-4`}>
      <h2 className="font-semibold">Draft provider version</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {([["providerCode", "Provider code", 80], ["providerCategory", "Category", 80], ["servicePurpose", "Service purpose", 80], ["processingRole", "Processing role", 80], ["documentationReference", "Agreement or assessment reference", 200]] as const).map(([key, label, max]) => <label className="space-y-1 text-sm" key={key}>{label}<input className={inputClass} required={key !== "documentationReference"} maxLength={max} value={draft[key]} onChange={e => setDraft(old => ({ ...old, [key]: e.target.value }))} /></label>)}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {PROVIDER_METADATA_FIELDS.map(key => <label className="space-y-1 text-sm" key={key}>{fieldLabels[key]}{key === "transferDecision" ?
          <select className={inputClass} value={draft.regionMetadata[key] ?? "REVIEW_REQUIRED"} onChange={e => setDraft(old => ({ ...old, regionMetadata: { ...old.regionMetadata, [key]: e.target.value } }))}>
            {PROVIDER_TRANSFER_DECISIONS.map(value => <option value={value} key={value}>{titleStatus(value)}</option>)}
          </select> : <input className={inputClass} maxLength={160} value={draft.regionMetadata[key] ?? ""} onChange={e => setDraft(old => ({ ...old, regionMetadata: { ...old.regionMetadata, [key]: e.target.value } }))} />}</label>)}
      </div>
      <fieldset className="space-y-2 border-t pt-3"><legend className="text-sm font-semibold">Processed sensitive-data classes</legend>
        {classes.length === 0 && <p className="text-sm text-[--kt-text-muted]">Register classifications first. An incomplete draft cannot receive approval.</p>}
        <div className="grid gap-2 sm:grid-cols-2">{classes.map(item => <label key={item.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.sensitiveDataClassIds.includes(item.id)} onChange={e => setDraft(old => ({ ...old, sensitiveDataClassIds: e.target.checked ? [...old.sensitiveDataClassIds, item.id] : old.sensitiveDataClassIds.filter(id => id !== item.id) }))} />{item.code.replaceAll("_", " ")}</label>)}</div>
      </fieldset>
      <label className="block space-y-1 text-sm">Safe operational notes<textarea className={inputClass} rows={3} maxLength={512} value={draft.safeNotes} onChange={e => setDraft(old => ({ ...old, safeNotes: e.target.value }))} /></label>
      <button className="rounded-lg border px-4 py-2 text-sm font-semibold" disabled={busy}>Save draft</button>
    </form>}
    <form className={`${panelClass} flex flex-wrap items-end gap-2`} onSubmit={filter}><label className="min-w-44 flex-1 space-y-1 text-sm">Filter by provider code<input className={inputClass} maxLength={80} value={search} onChange={e => setSearch(e.target.value)} /></label><button className="rounded-lg border px-4 py-2 text-sm" disabled={busy}>Search</button><span className="text-xs text-[--kt-text-muted]">Latest 200 versions</span></form>
    {!loadFailed && records.length === 0 && <p className={panelClass}>No provider governance versions found.</p>}
    {!loadFailed && records.map(row => {
      const self = row.createdByUserId === actorUserId;
      const transitions = (PROVIDER_REVIEW_TRANSITIONS[row.governanceStatus] ?? []).filter(status => status !== "ACTIVE" || (!self && !!row.createdByUserId && row.missingEvidence.length === 0));
      return <article key={row.id} className={`${panelClass} space-y-3`}>
        <div className="flex flex-wrap items-center justify-between gap-2"><div><h3 className="font-semibold">{row.providerCode} · v{row.effectiveVersion}</h3><p className="text-sm text-[--kt-text-muted]">{row.providerCategory} · {row.servicePurpose} · {row.processingRole}</p></div><strong className="text-sm capitalize">{row.independentlyReviewed ? "Independently reviewed" : row.governanceStatus === "ACTIVE" ? "Review evidence incomplete" : titleStatus(row.governanceStatus)}</strong></div>
        <dl className="grid gap-2 text-sm sm:grid-cols-2"><div><dt className="text-[--kt-text-muted]">Reference</dt><dd>{row.publicReference}</dd></div><div><dt className="text-[--kt-text-muted]">Agreement</dt><dd>{row.documentationReference || "Not recorded"}</dd></div>
          {PROVIDER_METADATA_FIELDS.map(key => <div key={key}><dt className="text-[--kt-text-muted]">{fieldLabels[key]}</dt><dd>{row.regionMetadata[key] || "Not recorded"}</dd></div>)}<div><dt className="text-[--kt-text-muted]">Classifications</dt><dd>{row.dataClasses.map(item => item.code.replaceAll("_", " ")).join(", ") || "None"}</dd></div></dl>
        {row.dataClasses.length > 0 && <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-semibold">Linked classification evidence</summary>
          {row.dataClasses.map(cls => <div className="mt-3 space-y-1" key={cls.id}><h4 className="font-medium">{cls.code.replaceAll("_", " ")}</h4>
            <p>Retention: {cls.retentionDataClass?.replaceAll("_", " ") || "Not recorded"}</p>
            <p>Purposes: {cls.allowedPurposes.join(", ") || "Not recorded"}</p>
            <p>Classification: {cls.classificationLevel || "Not recorded"} · Storage: {cls.storageRequirement?.replaceAll("_", " ") || "Not recorded"} · Logging: {cls.loggingRule || "Not recorded"}</p>
            <p>Access audit: {cls.accessAuditRequired ? "Required" : "Not required"} · Privacy export: {cls.exportable ? "Eligible for review" : "Not eligible"}</p>
            {cls.resourceMappings.length > 0 && <ul className="list-disc pl-5">{cls.resourceMappings.map(mapping => <li key={mapping.id}>{mapping.resourceType ?? "Redacted"}{mapping.resourceField ? `.${mapping.resourceField}` : ""} — {mapping.purpose ?? "Redacted"}</li>)}</ul>}
            <dl className="grid gap-1 sm:grid-cols-2">{Object.entries(cls.governanceMetadata).map(([key, value]) => <div key={key}><dt className="font-medium">{key.replace(/([A-Z])/g, " $1")}</dt><dd>{value}</dd></div>)}</dl>
          </div>)}
        </details>}
        {row.missingEvidence.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm"><li>Review evidence required:</li>{row.missingEvidence.map(item => <li key={item}>{item}</li>)}</ul>}
        {row.safeNotes && <p className="text-sm"><strong>Draft notes:</strong> {row.safeNotes}</p>}
        {row.reviewNote && <p className="text-sm"><strong>Review note:</strong> {row.reviewNote}</p>}
        <div className="flex flex-wrap gap-2">
          {canManage && <button type="button" className="rounded-lg border px-3 py-2 text-sm" disabled={busy} onClick={() => reuse(row)}>Create revised version</button>}
          {canReview && transitions.map(nextStatus => <button key={nextStatus} type="button" className="rounded-lg border px-3 py-2 text-sm capitalize" disabled={busy} onClick={() => setReview({ record: row, nextStatus, note: "", attested: false, operationId: `PPGOP-${crypto.randomUUID().toUpperCase()}` })}>{nextStatus === "ACTIVE" ? "Approve review" : titleStatus(nextStatus)}</button>)}
        </div>
        {review?.record.id === row.id && <form onSubmit={submitReview} className="space-y-3 border-t pt-3">
          <h4 className="font-semibold capitalize">Record {titleStatus(review.nextStatus)} decision</h4>
          <label className="block space-y-1 text-sm">Review reason<textarea className={inputClass} required minLength={20} maxLength={512} rows={3} value={review.note} onChange={e => setReview(old => old && ({ ...old, note: e.target.value }))} /></label>
          {review.nextStatus === "ACTIVE" && <label className="flex items-start gap-2 text-sm"><input type="checkbox" required checked={review.attested} onChange={e => setReview(old => old && ({ ...old, attested: e.target.checked }))} />I independently reviewed the exact evidence and documented provider obligations.</label>}
          <div className="flex gap-2"><button className="rounded-lg border px-3 py-2 text-sm font-semibold" disabled={busy}>Record decision</button><button type="button" disabled={busy} className="rounded-lg border px-3 py-2 text-sm" onClick={() => setReview(null)}>Cancel</button></div>
        </form>}
      </article>;
    })}
  </div>;
}
