"use client";
import { useState, type FormEvent } from "react";
import { CLASS_GOVERNANCE_FIELDS, PROVIDER_TRANSFER_DECISIONS, type ClassGovernanceMetadata } from "@/lib/privacy/provider-governance-contract";
const governanceLabels: Record<typeof CLASS_GOVERNANCE_FIELDS[number], string> = {
  sourceReference: "Source or collection reference", lawfulBasisReference: "Applicable basis reference", permittedRecipients: "Permitted recipient categories", accessRule: "Access and confidentiality rule", storageProviderReference: "Storage or provider reference", processingRegion: "Processing and hosting region", transferDecision: "Transfer assessment", transferReference: "Transfer assessment reference", disposalRule: "Disposal or preservation rule",
};

type ClassItem = { id: string; code: string; updatedAt: string; classificationLevel: string; storageRequirement: string; loggingRule: string; retentionDataClass: string | null; accessAuditRequired: boolean; exportable: boolean; status: string; allowedPurposes: string[]; governanceMetadata: ClassGovernanceMetadata; missingGovernanceEvidence: string[]; resourceMappings: { id: string; resourceType: string; resourceField: string | null; purpose: string }[] };
const field = "w-full rounded-lg border border-[--kt-border] bg-[--kt-surface] px-3 py-2 text-sm";
const panel = "rounded-xl border border-[--kt-border] bg-[--kt-surface] p-5";
const label = (value: string) => value.replaceAll("_", " ");
const empty = () => ({ code: "", classificationLevel: "", storageRequirement: "PRIVATE_MEDIA", loggingRule: "", retentionDataClass: "", accessAuditRequired: true, exportable: false, purposes: "", governanceMetadata: { transferDecision: "REVIEW_REQUIRED" } as ClassGovernanceMetadata, expectedUpdatedAt: "" });
const emptyMapping = () => ({ sensitiveDataClassId: "", resourceType: "", resourceField: "", purpose: "" });

async function json(path: string, input?: unknown) {
  const response = await fetch(path, input ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) } : { cache: "no-store" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.error) throw new Error(result.error === "SENSITIVE_POLICY_STALE_VERSION" ? "This classification changed after you opened it. Reload and review the current version before saving." : result.error ?? "Unable to save data.");
  return result;
}

export function SensitiveDataClassesManager({ initialRows, initialLoadFailed, canManage, codes, retentionClasses }: { initialRows: ClassItem[]; initialLoadFailed: boolean; canManage: boolean; codes: readonly string[]; retentionClasses: readonly string[] }) {
  const [rows, setRows] = useState(initialRows);
  const [draft, setDraft] = useState(empty);
  const [mapping, setMapping] = useState(emptyMapping);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(initialLoadFailed);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const selectedClass = rows.find(item => item.id === mapping.sensitiveDataClassId);
  async function refresh() {
    try { const response = await json("/api/admin/sensitive-data-classes"); if (!Array.isArray(response.data)) throw new Error("Classifications are unavailable."); setRows(response.data); setFailed(false); }
    catch (e) { setFailed(true); throw e; }
  }
  function edit(code: string) {
    const old = rows.find(item => item.code === code);
    setDraft(old ? { code, classificationLevel: old.classificationLevel, storageRequirement: old.storageRequirement, loggingRule: old.loggingRule, retentionDataClass: old.retentionDataClass ?? "", accessAuditRequired: old.accessAuditRequired, exportable: old.exportable, purposes: old.allowedPurposes.join("\n"), governanceMetadata: old.governanceMetadata, expectedUpdatedAt: old.updatedAt } : { ...empty(), code });
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const { purposes, retentionDataClass, expectedUpdatedAt, ...fields } = draft;
      await json("/api/admin/sensitive-data-classes", { ...fields, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}), ...(retentionDataClass ? { retentionDataClass } : {}), allowedPurposes: purposes.split("\n").map(s => s.trim()).filter(Boolean) });
      setNotice("Classification saved. Linked provider review evidence will be re-evaluated."); setDraft(empty()); await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Classification save failed."); } finally { setBusy(false); }
  }
  async function saveMapping(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try { await json("/api/admin/sensitive-data-classes/mappings", mapping); setNotice("Resource mapping saved."); setMapping(old => ({ ...old, resourceType: "", resourceField: "" })); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "Resource mapping failed."); } finally { setBusy(false); }
  }
  return <div className="space-y-4">
    <p className="text-sm text-[--kt-text-muted]">Enter only schema field names and policy references, never actual customer, employee or merchant details. These records describe governance requirements; they do not themselves grant access or execute data deletion.</p>
    {error && <p role="alert" className="rounded-lg border border-red-500 p-3 text-sm">{error}</p>}
    {notice && <p role="status" className="rounded-lg border p-3 text-sm">{notice}</p>}
    {failed && <div role="alert" className={panel}>Classification inventory is unavailable. <button type="button" className="underline" onClick={async () => { try { await refresh(); } catch { setError("Reload failed."); } }}>Retry</button></div>}
    {canManage && !failed && <form onSubmit={save} className={`${panel} space-y-3`}>
      <h2 className="font-semibold">Register or update classification</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">Sensitive data class<select className={field} value={draft.code} required onChange={e => edit(e.target.value)}><option value="">Choose category</option>{codes.map(code => <option key={code} value={code}>{label(code)}</option>)}</select></label>
        <label className="space-y-1 text-sm">Classification level<input className={field} required maxLength={40} value={draft.classificationLevel} onChange={e => setDraft(old => ({ ...old, classificationLevel: e.target.value }))} /></label>
        <label className="space-y-1 text-sm">Storage requirement<select className={field} value={draft.storageRequirement} onChange={e => setDraft(old => ({ ...old, storageRequirement: e.target.value }))}>{["PRIVATE_MEDIA", "DATABASE_RESTRICTED", "REDACTED_LOG_ONLY"].map(value => <option value={value} key={value}>{label(value)}</option>)}</select></label>
        <label className="space-y-1 text-sm">Logging rule<input className={field} required maxLength={80} value={draft.loggingRule} onChange={e => setDraft(old => ({ ...old, loggingRule: e.target.value }))} /></label>
        <label className="space-y-1 text-sm">Retention category<select className={field} value={draft.retentionDataClass} onChange={e => setDraft(old => ({ ...old, retentionDataClass: e.target.value }))}><option value="">Not yet associated</option>{retentionClasses.map(value => <option value={value} key={value}>{label(value)}</option>)}</select></label>
        <label className="space-y-1 text-sm">Permitted purposes (one per line)<textarea className={field} rows={3} required value={draft.purposes} onChange={e => setDraft(old => ({ ...old, purposes: e.target.value }))} /></label>
      </div>
      <fieldset className="grid gap-3 border-t pt-3 sm:grid-cols-2">
        <legend className="text-sm font-semibold">Processing obligations and policy references</legend>
        {CLASS_GOVERNANCE_FIELDS.map(key => <label className="space-y-1 text-sm" key={key}>{governanceLabels[key]}{key === "transferDecision" ?
          <select className={field} value={draft.governanceMetadata[key] ?? "REVIEW_REQUIRED"} onChange={e => setDraft(old => ({ ...old, governanceMetadata: { ...old.governanceMetadata, [key]: e.target.value } }))}>
            {PROVIDER_TRANSFER_DECISIONS.map(value => <option value={value} key={value}>{label(value)}</option>)}
          </select> : <input className={field} maxLength={160} value={draft.governanceMetadata[key] ?? ""} onChange={e => setDraft(old => ({ ...old, governanceMetadata: { ...old.governanceMetadata, [key]: e.target.value } }))} />}</label>)}
      </fieldset>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.accessAuditRequired} onChange={e => setDraft(old => ({ ...old, accessAuditRequired: e.target.checked }))} />Access audit required</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.exportable} onChange={e => setDraft(old => ({ ...old, exportable: e.target.checked }))} />Eligible for reviewed privacy export</label>
      <button className="rounded-lg border px-4 py-2 text-sm font-semibold" disabled={busy}>Save classification</button>
    </form>}
    {canManage && !failed && <form onSubmit={saveMapping} className={`${panel} space-y-3`}>
      <h2 className="font-semibold">Map source resource</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">Classification<select className={field} value={mapping.sensitiveDataClassId} required onChange={e => setMapping({ ...emptyMapping(), sensitiveDataClassId: e.target.value })}><option value="">Select class</option>{rows.filter(row => row.status === "ACTIVE").map(row => <option key={row.id} value={row.id}>{label(row.code)}</option>)}</select></label>
        <label className="space-y-1 text-sm">Permitted purpose<select className={field} value={mapping.purpose} required onChange={e => setMapping(old => ({ ...old, purpose: e.target.value }))}><option value="">Select purpose</option>{selectedClass?.allowedPurposes.map(value => <option key={value}>{value}</option>)}</select></label>
        <label className="space-y-1 text-sm">Resource type<input className={field} required maxLength={80} placeholder="e.g. Order" value={mapping.resourceType} onChange={e => setMapping(old => ({ ...old, resourceType: e.target.value }))} /></label>
        <label className="space-y-1 text-sm">Resource field (optional)<input className={field} maxLength={80} placeholder="e.g. recipientAddress" value={mapping.resourceField} onChange={e => setMapping(old => ({ ...old, resourceField: e.target.value }))} /></label>
      </div>
      <button className="rounded-lg border px-4 py-2 text-sm font-semibold" disabled={busy || !selectedClass}>Save mapping</button>
    </form>}
    {!failed && !rows.length && <p className={panel}>No classifications registered.</p>}
    {!failed && rows.map(row => <article className={`${panel} space-y-2`} key={row.id}>
      <h3 className="font-semibold">{label(row.code)}</h3>
      <p className="text-sm">{row.classificationLevel} · {label(row.storageRequirement)} · {row.status}</p><p className="text-sm">Retention: {row.retentionDataClass ? label(row.retentionDataClass) : "Not associated"} · Access audit: {row.accessAuditRequired ? "Required" : "Not required"} · Reviewed export: {row.exportable ? "Eligible" : "Not eligible"}</p>
      <p className="text-sm">Logging: {row.loggingRule} · Purposes: {row.allowedPurposes.join(", ") || "None"}</p>
      <h4 className="text-sm font-semibold">Processing obligations</h4>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">{CLASS_GOVERNANCE_FIELDS.map(key => <div key={key}><dt className="font-medium">{governanceLabels[key]}</dt><dd>{row.governanceMetadata[key] || "Not recorded"}</dd></div>)}</dl>
      {row.missingGovernanceEvidence.length > 0 && <p role="status" className="text-sm">Evidence incomplete: {row.missingGovernanceEvidence.length} processing obligations still need assessment.</p>}
      <h4 className="text-sm font-semibold">Source-resource mappings</h4>
      {row.resourceMappings.length ? <ul className="list-disc pl-5 text-sm">{row.resourceMappings.map(item => <li key={item.id}>{item.resourceType}{item.resourceField ? `.${item.resourceField}` : " (entire resource)"} — {item.purpose}</li>)}</ul> : <p className="text-sm text-[--kt-text-muted]">No mappings recorded.</p>}
      {canManage && <button type="button" className="rounded-lg border px-3 py-2 text-sm" onClick={() => edit(row.code)}>Edit classification</button>}
    </article>)}
  </div>;
}
