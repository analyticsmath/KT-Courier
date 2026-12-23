"use client";

import { useState } from "react";

export function CommissionPlanDraftForm({ stores = [], selectedStoreId, moduleRates = [] }: {
  stores?: readonly { id: string; name: string; status?: string }[];
  selectedStoreId?: string;
  moduleRates?: readonly { id: string; name: string; updatedAt: string; bps: number }[];
}) {
  const [moduleId, setModuleId] = useState("");
  const chosenRate = moduleRates.find(rate => rate.id === moduleId);
  const [message, setMessage] = useState<string | null>(null);
  const [subjectType, setSubjectType] = useState(selectedStoreId ? "MARKETPLACE_STORE_ORDER" : "COURIER_ORDER");
  const [courierScope, setCourierScope] = useState<"GLOBAL:COURIER_ORDER" | "QA:COURIER_ORDER" | "PROMOTER">("GLOBAL:COURIER_ORDER");
  async function submit(formData: FormData) {
    setMessage(null);
    const source = subjectType === "MARKETPLACE_STORE_ORDER" ? chosenRate : undefined;
    const body = { ...(source ? { moduleSource: { id: source.id, updatedAt: source.updatedAt } } : {}), subjectType, scopeKey: subjectType === "MARKETPLACE_STORE_ORDER" ? `STORE:${formData.get("storeId")}` : courierScope === "PROMOTER" ? "PROMOTER:" + String(formData.get("programmeCode")).trim().toUpperCase() : courierScope, basisType: formData.get("basisType"), effectiveFrom: new Date(String(formData.get("effectiveFrom"))).toISOString(), effectiveUntil: formData.get("effectiveUntil") ? new Date(String(formData.get("effectiveUntil"))).toISOString() : null, calculationVersion: String(formData.get("calculationVersion")), rules: [{ ruleCode: String(formData.get("ruleCode")).toUpperCase(), allocationType: subjectType === "COURIER_ORDER" && courierScope === "PROMOTER" ? "BENEFICIARY_COMMISSION_PAYABLE" : "PLATFORM_COMMISSION_REVENUE", beneficiaryType: subjectType === "COURIER_ORDER" && courierScope === "PROMOTER" ? "PROMOTER" : "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: subjectType === "MARKETPLACE_STORE_ORDER" ? Math.round(Number(formData.get("ratePercent")) * 100) : Number(formData.get("rateBasisPoints")), priority: 10, isRequired: true }], operationId: crypto.randomUUID() };
    const response = await fetch("/api/admin/commission-plans", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json() as { error?: string; plan?: { publicReference: string } };
    setMessage(response.ok ? `Draft ${data.plan?.publicReference ?? "commission plan"} created. Refresh to inspect it.` : data.error ?? "Unable to create commission plan draft.");
  }
  return <form action={submit} className="grid gap-3 rounded border border-[--kt-border] p-4" aria-label="create-commission-plan">
    <h2 className="font-semibold">Create commission plan draft</h2>
    <p className="text-sm text-[--kt-text-muted]">Supply the agreed commercial rate. Independent approval is required before activation.</p>
    <div><label htmlFor="commission-subject">Policy subject</label><select id="commission-subject" value={subjectType} onChange={(event) => setSubjectType(event.target.value)}><option value="COURIER_ORDER">Courier orders</option><option value="MARKETPLACE_STORE_ORDER" disabled={!stores.length}>Marketplace store settlement</option></select></div>
    {subjectType === "COURIER_ORDER" && (
      <div>
        <label htmlFor="commission-courier-scope">Courier policy scope</label>
        <select id="commission-courier-scope" value={courierScope} onChange={(event) => setCourierScope(event.target.value as "GLOBAL:COURIER_ORDER" | "QA:COURIER_ORDER" | "PROMOTER")}>
          <option value="GLOBAL:COURIER_ORDER">GLOBAL:COURIER_ORDER (Production &amp; Global Courier)</option>
          <option value="PROMOTER">KT50 programme reward (platform-funded)</option>
          <option value="QA:COURIER_ORDER">QA:COURIER_ORDER (Isolated QA Acceptance Courier Orders Only)</option>
        </select>
      </div>
    )}
    {subjectType === "COURIER_ORDER" && courierScope === "PROMOTER" && <div><label htmlFor="programme-code">KT50 programme code</label><input id="programme-code" name="programmeCode" required pattern="[A-Za-z0-9_-]{3,48}" /><p className="text-sm">The specified reward is paid by KT Couriers only after qualifying sales settle and cannot exceed their remaining platform commission revenue.</p></div>}
    {subjectType === "MARKETPLACE_STORE_ORDER" && <>
      <div><label htmlFor="commission-store">Store</label><select id="commission-store" name="storeId" required defaultValue={selectedStoreId ?? ""}><option value="" disabled>Choose a pending or active store</option>{stores.map((store) => <option key={store.id} value={store.id}>{store.name}{store.status === "PENDING" ? " (pending)" : ""}</option>)}</select></div>
      {moduleRates.length > 0 && <label>Rate source
        <select value={moduleId} onChange={event => setModuleId(event.target.value)}>
          <option value="">Individually negotiated</option>
          {moduleRates.map(rate => <option key={rate.id} value={rate.id}>{rate.name} · {(rate.bps / 100).toFixed(2)}%</option>)}
        </select>
        <span className="block text-sm">The approved agreement applies to this store across categories. Later module edits require a new agreement.</span>
      </label>}
      <p>Choose a negotiated commission of 8–10% on seller subtotal. Delivery fees remain separate.</p>
    </>}
    <div><label htmlFor="commission-basis">Basis</label><select key={subjectType} id="commission-basis" name="basisType" defaultValue="ORDER_SUBTOTAL"><option value="ORDER_SUBTOTAL">Order subtotal</option>{subjectType === "COURIER_ORDER" && <option value="ORDER_TOTAL">Order total</option>}</select></div>
    <label htmlFor="commission-effective-from">Effective from<input id="commission-effective-from" name="effectiveFrom" type="datetime-local" required /></label>
    <label htmlFor="commission-effective-until">Effective until (exclusive)<input id="commission-effective-until" name="effectiveUntil" type="datetime-local" /></label>
    <label htmlFor="commission-calculation-version">Calculation version<input id="commission-calculation-version" name="calculationVersion" defaultValue="commission-v1" required /></label>
    <label htmlFor="commission-rule-code">Platform rule code<input id="commission-rule-code" name="ruleCode" defaultValue="PLATFORM_COMMISSION" required /></label>
    {subjectType === "MARKETPLACE_STORE_ORDER" ? <label htmlFor="commission-percent">Rate (%)<input key={moduleId} id="commission-percent" name="ratePercent" readOnly={!!chosenRate} defaultValue={chosenRate ? (chosenRate.bps / 100).toFixed(2) : ""} type="number" min="8" max="10" step="0.01" required /></label> : <label htmlFor="commission-bps">Rate (basis points; 100 equals 1%)<input id="commission-bps" name="rateBasisPoints" type="number" min="0" max="10000" step="1" required /></label>}
    <button type="submit">Create draft</button>{message ? <p role="status">{message}</p> : null}
  </form>;
}
