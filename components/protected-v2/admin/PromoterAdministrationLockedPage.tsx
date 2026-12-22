"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { PromoterTeamEditor } from "./PromoterTeamEditor";
import { PromoterRankEditor, PromoterRankReview, rankEditorPayload, useRankEditor } from "./PromoterRankEditor";
import { PromoterRewardEditor, PromoterRewardReview, rewardDraft, rewardPayload } from "./PromoterRewardEditor";
import { validateSupplementalRewards } from "@/lib/promoters/supplemental-reward-policy";
import { validateRankConfiguration } from "@/lib/promoters/rank-configuration";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";

type RecordRow = Record<string, unknown>;
const modules = ["promoters", "promoter-programs", "promoter-attributions", "promoter-qualifications", "promoter-earnings", "promoter-fraud", "promoter-reconciliation", "promoter-disputes", "promoter-assets", "promoter-agreements"];
const targets = {
  CUSTOMER: ["CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", "CUSTOMER_FIRST_COMPLETED_SETTLED_MARKETPLACE_ORDER"],
  BUSINESS_CUSTOMER: ["BUSINESS_FIRST_COMPLETED_SETTLED_ORDER"],
  STORE: ["STORE_FIRST_SETTLED_MARKETPLACE_ORDER"],
  DRIVER: ["DRIVER_FIRST_COMPLETED_SETTLED_DELIVERY"],
};
const label = (value: string) => value.replaceAll("_", " ").toLowerCase().replace(/^./, char => char.toUpperCase());
const termsFields = ["qualifyingEventType", "attributionWindowDays", "qualificationHoldDays", "commissionPlanVersionId", "geographicPolicyVersion", "fraudPolicyVersion", "disclosurePolicyVersion", "reversalPolicyVersion", "legalTermsVersion", "startsAt", "endsAt", "maximumQualificationsPerPromoter", "maximumQualificationsPerDay", "maximumQualificationsPerSubject"];
const visibleFields = ["publicReference", "code", "name", "displayName", "title", "targetType", "subjectType", "qualifyingEventType", "rewardKind", "status", "reason", "priority", "safeSummary", "grossAmount", "payableAmount", "reversedAmount", "withdrawnAmount", "createdAt", "startsAt", "endsAt", "holdUntil"];
const actionMap: Record<string, Record<string, string[]>> = {
  "promoters": { APPLIED: ["approve", "request-changes", "terminate"], CHANGES_REQUIRED: ["approve", "terminate"], APPROVED: ["activate", "terminate"], ACTIVE: ["suspend", "terminate"], SUSPENDED: ["terminate"] },
  "promoter-programs": { DRAFT: ["submit"], UNDER_REVIEW: ["approve", "reject"], APPROVED: ["activate"], ACTIVE: ["pause", "end"], PAUSED: ["end"] },
  "promoter-assets": { DRAFT: ["submit", "approve", "reject"], APPROVED: ["retire"] },
  "promoter-agreements": { DRAFT: ["submit", "approve"], APPROVED: ["activate"], ACTIVE: ["retire"] },
  "promoter-reconciliation": { OPEN: ["rescan", "retry-attribution", "retry-qualification", "retry-accrual", "retry-release", "retry-reversal"], MONITORING: ["rescan", "retry-qualification", "retry-accrual", "retry-release", "retry-reversal"] },
};
const control = "w-full rounded border border-slate-300 bg-white px-3 py-2 text-slate-900";
const button = "rounded border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50";
const primary = "rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50";

function ProgrammeForm({ onSave, busy, initial, replacement = false }: { onSave: (body: RecordRow) => Promise<void>; busy: boolean; initial?: RecordRow; replacement?: boolean }) {
  const [rankConfig, setRankConfig] = useRankEditor(initial);
  const [rewards, setRewards] = useState(() => rewardDraft(initial));
  const [formError, setFormError] = useState("");
  const [target, setTarget] = useState<keyof typeof targets>((initial?.targetType as keyof typeof targets) ?? "CUSTOMER");
  const value = (key: string) => initial?.[key] == null ? "" : String(initial[key]);
  const [programmeCode, setProgrammeCode] = useState(() => String(initial?.code ?? ""));
  const [plans, setPlans] = useState<{ id: string; publicReference: string; versionNumber: number }[]>([]);
  const [planStatus, setPlanStatus] = useState("");
  useEffect(() => {
    const code = programmeCode.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,48}$/.test(code)) return;
    const controller = new AbortController();
    fetch("/api/admin/commission-plans?status=ACTIVE&pageSize=100&promoterProgramme=" + encodeURIComponent(code), { signal: controller.signal, cache: "no-store" })
      .then(async response => { if (!response.ok) throw new Error("Commission plans unavailable"); return response.json(); })
      .then(result => { if (!controller.signal.aborted) { setPlans(result.data ?? []); setPlanStatus((result.data ?? []).length ? "" : "No active reward plan for this code."); } })
      .catch(() => { if (!controller.signal.aborted) { setPlans([]); setPlanStatus("Unable to load approved reward plans. Check commission permissions."); } });
    return () => controller.abort();
  }, [programmeCode]);
  const dateValue = (key: string) => { if (!value(key)) return ""; const d = new Date(value(key)); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0,16); };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError("");
    const configuration = rankEditorPayload(rankConfig);
    const rewardTerms = rewardPayload(rewards);
    const form = new FormData(event.currentTarget);
    try { validateRankConfiguration(configuration); validateSupplementalRewards(rewardTerms, configuration.rankDefinitions, String(form.get("qualifyingEventType"))); } catch (error) { setFormError(error instanceof Error ? error.message : "Check the rank and rule definitions."); return; }
    const get = (name: string) => String(form.get(name) ?? "").trim();
    const date = (name: string) => new Date(get(name)).toISOString();
    const optionalInt = (name: string) => get(name) ? { [name]: Number(get(name)) } : {};
    const versionTerms = {
      ...rewardTerms,
      qualifyingEventType: get("qualifyingEventType"), attributionWindowDays: Number(get("attributionWindowDays")), qualificationHoldDays: Number(get("qualificationHoldDays")),
      commissionPlanVersionId: get("commissionPlanVersionId"), geographicPolicyVersion: get("geographicPolicyVersion"), fraudPolicyVersion: get("fraudPolicyVersion"), disclosurePolicyVersion: get("disclosurePolicyVersion"),
      reversalPolicyVersion: get("reversalPolicyVersion"), legalTermsVersion: get("legalTermsVersion"), startsAt: date("startsAt"), ...(get("endsAt") ? { endsAt: date("endsAt") } : {}),
      ...optionalInt("maximumQualificationsPerPromoter"), ...optionalInt("maximumQualificationsPerDay"), ...optionalInt("maximumQualificationsPerSubject"),
    };
    void onSave(replacement ? { ...versionTerms, ...configuration } : { name: get("name"), code: get("code"), targetType: target, versionTerms, ...configuration });
  };
  return <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
    <label>Programme name<input className={control} required name="name" readOnly={replacement} defaultValue={value("name")} minLength={3} maxLength={160}/></label>
    <label>Programme code<input className={control} required name="code" readOnly={replacement} value={programmeCode} onChange={e => { setProgrammeCode(e.target.value); setPlans([]); setPlanStatus(""); }} pattern="[A-Za-z0-9_-]{3,48}"/></label>
    <label>Acquisition target<select className={control} disabled={replacement} value={target} onChange={e => setTarget(e.target.value as keyof typeof targets)}>{Object.keys(targets).map(key => <option key={key} value={key}>{label(key)}</option>)}</select></label>
    <label>Qualifying event<select key={target} className={control} name="qualifyingEventType" defaultValue={value("qualifyingEventType")}>{targets[target].map(event => <option key={event} value={event}>{label(event)}</option>)}</select></label>
    {[
      ["attributionWindowDays", "Attribution period (days)", 1], ["qualificationHoldDays", "Earnings hold (days)", 0],
      ["maximumQualificationsPerPromoter", "Maximum qualifications per promoter (optional)", 1],
      ["maximumQualificationsPerDay", "Maximum qualifications per day (optional)", 1],
      ["maximumQualificationsPerSubject", "Maximum qualifications per subject (optional)", 1],
    ].map(([name, title, min], index) => <label key={name}>{title}<input className={control} type="number" name={String(name)} defaultValue={value(String(name))} required={index < 2} min={Number(min)} max={index < 2 ? 3650 : undefined} step="1"/></label>)}
    <label>Approved KT50 reward plan<select key={programmeCode + plans.map(plan => plan.id).join(",")} className={control} required name="commissionPlanVersionId" defaultValue={value("commissionPlanVersionId")}><option value="">Select a reward plan</option>{plans.map(plan => <option key={plan.id} value={plan.id}>{plan.publicReference} · version {plan.versionNumber}</option>)}</select><span className="text-xs">{planStatus} <Link className="underline" href="/admin/commission-plans">Manage programme reward plans</Link></span></label>
    {[
      ["geographicPolicyVersion", "Coverage policy reference"], ["fraudPolicyVersion", "Fraud policy reference"],
      ["disclosurePolicyVersion", "Disclosure policy reference"], ["reversalPolicyVersion", "Reversal policy reference"], ["legalTermsVersion", "Agreement terms reference"],
    ].map(([name, title]) => <label key={name}>{title}<input required className={control} name={name} defaultValue={value(name)} maxLength={120}/></label>)}
    <label>Effective from<input required type="datetime-local" name="startsAt" defaultValue={replacement ? "" : dateValue("startsAt")} className={control}/></label>
    <label>Effective until (optional)<input type="datetime-local" name="endsAt" defaultValue={replacement ? "" : dateValue("endsAt")} className={control}/></label>
    <PromoterRankEditor value={rankConfig} onChange={setRankConfig} busy={busy}/>
    <PromoterRewardEditor value={rewards} onChange={setRewards} ranks={rankEditorPayload(rankConfig).rankDefinitions} target={target} busy={busy}/>
    {formError && <p role="alert" className="sm:col-span-2 text-red-700">{formError}</p>}
    <div className="sm:col-span-2"><button type="submit" className={primary} disabled={busy}>Save programme draft</button></div>
  </form>;
}

function SupportingDraftForm({ resource, busy, onSave }: { resource: string; busy: boolean; onSave: (body: RecordRow) => Promise<void> }) {
  const agreement = resource === "promoter-agreements";
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields = Object.fromEntries(new FormData(e.currentTarget).entries());
    if (agreement) {
      fields.effectiveFrom = new Date(String(fields.effectiveFrom)).toISOString();
      if (fields.effectiveUntil) fields.effectiveUntil = new Date(String(fields.effectiveUntil)).toISOString(); else delete fields.effectiveUntil;
    }
    void onSave(fields);
  }
  const agreementFields = [["termsContent", "Agreement terms"], ["disclosureRequirements", "Disclosure requirements"], ["prohibitedConduct", "Prohibited conduct"], ["privacyTerms", "Privacy terms"], ["taxNotice", "Tax notice"], ["terminationPolicy", "Termination policy"]];
  const assetFields = [["description", "Description"], ["approvedClaims", "Approved claims"], ["prohibitedAlterations", "Prohibited alterations"]];
  return <form className="grid gap-4 sm:grid-cols-2" onSubmit={save}>
    <label className="sm:col-span-2">Title<input className={control} required name="title" minLength={agreement ? 8 : 3} maxLength={agreement ? 200 : 160}/></label>
    {!agreement && <>
      <label>Asset type<select className={control} name="assetType">{["SOCIAL_IMAGE", "PRINT_FLYER", "QR_CODE", "TEXT_TEMPLATE", "BUSINESS_OUTREACH_TEMPLATE", "PROGRAM_GUIDE"].map(item => <option key={item} value={item}>{label(item)}</option>)}</select></label>
      <label>Required disclosure<select className={control} name="requiredDisclosure">{["Ad", "Sponsored", "Paid promotion", "Promoter link"].map(item => <option key={item}>{item}</option>)}</select></label>
      <label className="sm:col-span-2">Trusted asset reference<input className={control} required name="trustedAssetReference" minLength={6} maxLength={160} pattern="[A-Za-z0-9._:-]{6,160}"/></label>
    </>}
    {(agreement ? agreementFields : assetFields).map(([name, title]) => <label key={name} className="sm:col-span-2">{title}<textarea rows={3} className={control} name={name} required={name !== "description"} minLength={agreement ? 8 : name === "description" ? 0 : 3} maxLength={agreement ? name === "termsContent" ? 20000 : 10000 : name === "description" ? 1000 : 4000}/></label>)}
    {agreement && <><label>Effective from<input required type="datetime-local" name="effectiveFrom" className={control}/></label><label>Effective until (optional)<input type="datetime-local" name="effectiveUntil" className={control}/></label></>}
    <div className="sm:col-span-2"><button type="submit" className={primary} disabled={busy}>Save draft</button></div>
  </form>;
}

export function PromoterAdministrationLockedPage({ title }: { title: string; detail?: boolean }) {
  const pathname = usePathname();
  const resource = pathname.split("/")[2];
  const isNew = pathname === "/admin/promoter-programs/new";
  const endpoint = isNew ? "/api/admin/promoter-programs" : "/api" + pathname;
  const [rows, setRows] = useState<RecordRow[]>([]);
  const [state, setState] = useState("loading");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [showDraft, setShowDraft] = useState(isNew);
  const [editing, setEditing] = useState("");
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      const body = await response.json();
      if (signal?.aborted) return;
      if (!response.ok) { setState(response.status === 503 ? "locked" : response.status === 403 || response.status === 401 ? "denied" : "error"); return; }
      const records = body[resource] ?? Object.values(body)[0];
      setRows(Array.isArray(records) ? records : records && typeof records === "object" ? [records] : []);
      setState("ready");
    } catch { if (!signal?.aborted) setState("error"); }
  }, [endpoint, resource]);
  useEffect(() => { const controller = new AbortController(); void Promise.resolve().then(() => { if (!controller.signal.aborted) return load(controller.signal); }); return () => controller.abort(); }, [load]);
  async function mutate(path: string, body: RecordRow = {}, method = "POST") {
    setBusy(true); setMessage("");
    try {
      const response = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, operationId: "admin-promoter:" + crypto.randomUUID() }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(typeof result.message === "string" ? result.message : typeof result.error === "string" ? result.error : "The operation was rejected. Check permissions and the record's current state."); return; }
      setMessage("Action recorded. The current status is shown below."); setShowDraft(false); setEditing(""); await load();
    } catch { setMessage("The request could not be completed. Refresh before trying again."); }
    finally { setBusy(false); }
  }
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="KT50" title={title} description="Review actual records and perform permitted actions. Qualification and earnings depend on verified settled activity."/>
    <nav aria-label="Promoter administration" className="mb-5 flex flex-wrap gap-2">
      {modules.map(module => <Link className={button} key={module} href={"/admin/" + module}>{label(module.replace(/^promoter-/, "").replaceAll("-", " "))}</Link>)}
    </nav>
    {state === "locked" ? <section className="rounded border p-4"><h2 className="font-semibold">KT50 has not been activated</h2><p className="mt-2">Complete the independent module activation in Scope Governance. Once activated, the records and permitted actions will appear here.</p><Link className="mt-2 inline-block underline" href="/admin/production-readiness">Open production readiness</Link></section> :
      state === "denied" ? <p role="alert">Your account does not have access to these records.</p> :
      state === "error" ? <p role="alert">Records could not be loaded. <button className={button} onClick={() => void load()}>Try again</button></p> :
      state === "loading" ? <p role="status">Loading records…</p> : <>
        <div className="mb-4 flex flex-wrap gap-2"><button className={button} onClick={() => void load()} disabled={busy}>Refresh records</button>
        {["promoter-programs", "promoter-assets", "promoter-agreements"].includes(resource) && <button className={primary} onClick={() => setShowDraft(!showDraft)} disabled={busy}>{showDraft ? "Close draft form" : resource === "promoter-programs" ? "New programme" : "New draft"}</button>}</div>
        {showDraft && resource === "promoter-programs" && <section className="mb-5 rounded border p-4"><h2 className="mb-4 font-semibold">New programme draft</h2><ProgrammeForm busy={busy} onSave={body => mutate("/api/admin/promoter-programs", body)}/></section>}
        {showDraft && ["promoter-assets", "promoter-agreements"].includes(resource) && <section className="mb-5 rounded border p-4"><h2 className="mb-4 font-semibold">New draft</h2><SupportingDraftForm resource={resource} busy={busy} onSave={body => mutate("/api/admin/" + resource, body)}/></section>}
        {!rows.length ? <p>No records yet.</p> : <div className="grid gap-3">{rows.map((row, index) => {
          const reference = typeof row.publicReference === "string" ? row.publicReference : "";
          const status = String(row.status ?? "");
          const actions = actionMap[resource]?.[status] ?? [];
          const version = Array.isArray(row.versions) ? row.versions[0] as RecordRow | undefined : undefined;
          return <section key={reference || index} className="rounded border p-4"><h2 className="mb-2 font-semibold">{String(row.name ?? row.title ?? row.displayName ?? reference)}</h2>
            <dl className="grid gap-2 sm:grid-cols-3">{visibleFields.filter(key => row[key] != null).map(key => <div key={key}><dt className="text-sm text-slate-600">{key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, char => char.toUpperCase())}</dt><dd className="break-words">{String(row[key])}</dd></div>)}</dl>
            {reference && resource === "promoters" && !["TERMINATED", "SUSPENDED"].includes(status) && <details className="mt-3 rounded border p-3"><summary className="cursor-pointer font-medium">Review identity, tax and payout evidence</summary><p className="my-2 text-sm">Verify genuine supporting records before changing readiness. Do not enter bank details or identity numbers here.</p><form className="grid gap-3 sm:grid-cols-2" onSubmit={e => { e.preventDefault(); const body = Object.fromEntries(new FormData(e.currentTarget).entries()); void mutate("/api/admin/promoters/" + encodeURIComponent(reference) + "/compliance", body); }}>
              {([["identityStatus", "Identity", "VERIFIED"], ["taxProfileStatus", "Tax profile", "READY"], ["payoutReadinessStatus", "Payout destination", "READY"]] as const).map(([field, label, ready]) => <label key={field}>{label}<select className={control} name={field} defaultValue={String(row[field] ?? "PENDING")}><option value="PENDING">Pending</option><option value={ready}>Verified / ready</option></select></label>)}
              <label>Verification record reference<input className={control} name="evidenceReference" required minLength={6} maxLength={160} pattern="[A-Za-z0-9._:\-]{6,160}"/></label><button className={primary} disabled={busy} type="submit">Save reviewed compliance</button>
            </form></details>}
            {version && <details className="mt-3 rounded border p-3"><summary className="cursor-pointer font-medium">Review programme terms · v{String(version.versionNumber)}</summary><dl className="mt-3 grid gap-2 sm:grid-cols-3">{termsFields.filter(key => version[key] != null).map(key => <div key={key}><dt className="text-sm text-slate-600">{key.replace(/([a-z])([A-Z])/g, "$1 $2")}</dt><dd className="break-words">{String(version[key])}</dd></div>)}</dl><PromoterRankReview version={version}/><PromoterRewardReview version={version}/></details>}
            {reference && resource === "promoter-programs" && status === "ACTIVE" && <PromoterTeamEditor reference={reference}/>}
            {reference && resource === "promoter-programs" && status === "DRAFT" && version && <div className="mt-3">
              <button className={button} disabled={busy} onClick={() => setEditing(editing === reference ? "" : reference)}>{editing === reference ? "Cancel edit" : "Edit draft"}</button>
              {editing === reference && <div className="mt-4"><ProgrammeForm initial={{ ...row, ...version }} busy={busy} onSave={body => mutate("/api/admin/" + resource + "/" + encodeURIComponent(reference), body, "PATCH")}/></div>}
            </div>}
            {reference && resource === "promoter-programs" && ["ENDED", "REJECTED"].includes(status) && version && <div className="mt-3">
              <button className={button} disabled={busy} onClick={() => setEditing(editing === reference ? "" : reference)}>{editing === reference ? "Cancel replacement" : "Draft replacement version"}</button>
              {editing === reference && <div className="mt-4"><ProgrammeForm initial={{ ...row, ...version }} replacement busy={busy} onSave={body => mutate("/api/admin/" + resource + "/" + encodeURIComponent(reference) + "/versions", body)}/></div>}
            </div>}
            {["promoter-assets", "promoter-agreements"].includes(resource) && <details className="mt-3 rounded border p-3"><summary className="cursor-pointer font-medium">Review draft content</summary>{["trustedAssetReference", "requiredDisclosure", "approvedClaims", "prohibitedAlterations", "termsContent", "disclosureRequirements", "prohibitedConduct", "privacyTerms", "taxNotice", "terminationPolicy", "effectiveFrom", "effectiveUntil"].filter(key => row[key] != null).map(key => <div className="mt-3" key={key}><h3 className="font-medium">{key.replace(/([a-z])([A-Z])/g, "$1 $2")}</h3><p className="whitespace-pre-wrap break-words">{String(row[key])}</p></div>)}</details>}
            {reference && actions.length > 0 && <div className="mt-4 flex flex-wrap gap-2">{actions.map(action => <button className={button} disabled={busy} key={action} onClick={() => { if (window.confirm("Confirm " + label(action.replaceAll("-", " ")) + " for " + reference + "?")) void mutate("/api/admin/" + resource + "/" + encodeURIComponent(reference) + "/" + action); }}>{label(action.replaceAll("-", " "))}</button>)}</div>}
          </section>;
        })}</div>}
      </>}
    <p className="mt-4" role="status">{message}</p>
  </ProtectedPageFrame>;
}
