"use client";

import { planInstant } from "./commission-display";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useRef } from "react";

export function CommissionPlanDraftForm({ stores = [], selectedStoreId, moduleRates = [], canActivate = false }: {
  canActivate?: boolean;
  stores?: readonly { id: string; name: string; status?: string }[];
  selectedStoreId?: string;
  moduleRates?: readonly { id: string; name: string; updatedAt: string; bps: number }[];
}) {
  const [moduleId, setModuleId] = useState("");
  const chosenRate = moduleRates.find(rate => rate.id === moduleId);
  const [message, setMessage] = useState<string | null>(null);
  const [subjectType, setSubjectType] = useState(selectedStoreId ? "MARKETPLACE_STORE_ORDER" : "COURIER_ORDER");
  const [courierScope, setCourierScope] = useState<"GLOBAL:COURIER_ORDER" | "QA:COURIER_ORDER" | "PROMOTER">("GLOBAL:COURIER_ORDER");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ id: string; publicReference: string; status: string; scopeKey: string } | null>(null);
  const request = useRef<{ signature: string; operationId: string } | null>(null);
  const storePlan = subjectType === "MARKETPLACE_STORE_ORDER";
  const direct = canActivate && (storePlan || courierScope === "GLOBAL:COURIER_ORDER");
  async function submit(formData: FormData, activate: boolean) {
    if (busy || created) return;
    setMessage(null);
    const end = formData.get("effectiveUntil");
    if (end && String(end) <= String(formData.get("effectiveFrom"))) {
      setMessage("Choose an end time after the start time.");
      return;
    }
    const source = subjectType === "MARKETPLACE_STORE_ORDER" ? chosenRate : undefined;
    const promoter = !storePlan && courierScope === "PROMOTER";
    const scopeKey = storePlan ? `STORE:${formData.get("storeId")}`
      : promoter ? "PROMOTER:" + String(formData.get("programmeCode")).trim().toUpperCase() : courierScope;
    const body = {
      ...(activate ? { activate: true } : {}),
      ...(source ? { moduleSource: { id: source.id, updatedAt: source.updatedAt } } : {}),
      subjectType, scopeKey, basisType: formData.get("basisType"),
      effectiveFrom: planInstant(String(formData.get("effectiveFrom"))),
      effectiveUntil: end ? planInstant(String(end)) : null,
      calculationVersion: String(formData.get("calculationVersion")),
      rules: [{
        ruleCode: String(formData.get("ruleCode")).toUpperCase(),
        allocationType: promoter ? "BENEFICIARY_COMMISSION_PAYABLE" : "PLATFORM_COMMISSION_REVENUE",
        beneficiaryType: promoter ? "PROMOTER" : "PLATFORM",
        calculationMethod: "PERCENTAGE_BPS",
        rateBasisPoints: Math.round(Number(formData.get("ratePercent")) * 100),
        priority: 10, isRequired: true,
      }],
    };
    const signature = JSON.stringify(body);
    if (request.current?.signature !== signature) request.current = { signature, operationId: crypto.randomUUID() };
    setBusy(true);
    try {
      const response = await fetch("/api/admin/commission-plans", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, operationId: request.current.operationId }),
      });
      const data = await response.json();
      if (!response.ok) return setMessage(data.error || "Check the plan details and try again.");
      if (!data.plan?.id || !data.plan.publicReference || (activate && (data.plan.status !== "ACTIVE" || data.plan.scopeKey !== scopeKey))) throw new Error();
      setCreated(data.plan);
      router.refresh();
    } catch {
      setMessage("We couldn’t confirm whether the plan was saved. Check All plans before retrying.");
    } finally {
      setBusy(false);
    }
  }
  return <form onSubmit={event => { event.preventDefault(); void submit(new FormData(event.currentTarget), direct && (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "activate"); }}
    onChange={() => setMessage(null)} className="cp-form" aria-label="create-commission-plan">
    <fieldset className="cp-fields" disabled={busy || !!created}>
      <legend>Commission terms</legend>
    <div><label htmlFor="commission-subject">Policy subject</label><select id="commission-subject" value={subjectType} onChange={(event) => setSubjectType(event.target.value)}><option value="COURIER_ORDER">Courier orders</option><option value="MARKETPLACE_STORE_ORDER" disabled={!stores.length}>Marketplace store</option></select></div>
    {subjectType === "COURIER_ORDER" && (
      <div>
        <label htmlFor="commission-courier-scope">Courier policy scope</label>
        <select id="commission-courier-scope" value={courierScope} onChange={(event) => setCourierScope(event.target.value as "GLOBAL:COURIER_ORDER" | "QA:COURIER_ORDER" | "PROMOTER")}>
          <option value="GLOBAL:COURIER_ORDER">All courier orders</option>
          <option value="PROMOTER">KT50 programme reward (platform-funded)</option>
          <option value="QA:COURIER_ORDER">Test orders only (QA)</option>
        </select>
      </div>
    )}
    {subjectType === "COURIER_ORDER" && courierScope === "PROMOTER" && <div><label htmlFor="programme-code">KT50 programme code</label><input id="programme-code" name="programmeCode" required pattern="[A-Za-z0-9_\-]{3,48}" /><p className="text-sm">KT Couriers pays this reward from the remaining commission after settlement.</p></div>}
    {subjectType === "MARKETPLACE_STORE_ORDER" && <>
      <div><label htmlFor="commission-store">Store</label><select id="commission-store" name="storeId" required defaultValue={selectedStoreId ?? ""}><option value="" disabled>Choose a pending or active store</option>{stores.map((store) => <option key={store.id} value={store.id}>{store.name}{store.status === "PENDING" ? " (pending)" : ""}</option>)}</select></div>
      {moduleRates.length > 0 && <label>Rate source
        <select value={moduleId} onChange={event => setModuleId(event.target.value)}>
          <option value="">Agreed with the store</option>
          {moduleRates.map(rate => <option key={rate.id} value={rate.id}>{rate.name} · {(rate.bps / 100).toFixed(2)}%</option>)}
        </select>
        <small>This rate applies across the store. Future rate changes need a new agreement.</small>
      </label>}

    </>}
    <div><label htmlFor="commission-basis">Basis</label><select key={subjectType} id="commission-basis" name="basisType" defaultValue="ORDER_SUBTOTAL"><option value="ORDER_SUBTOTAL">Order subtotal</option>{subjectType === "COURIER_ORDER" && <option value="ORDER_TOTAL">Order total</option>}</select></div>
    <div><label htmlFor="commission-percent">Rate (%)</label>
      <input key={subjectType + moduleId} id="commission-percent" name="ratePercent" readOnly={storePlan && !!chosenRate}
        defaultValue={storePlan && chosenRate ? (chosenRate.bps / 100).toFixed(2) : ""} type="number"
        min={storePlan ? 8 : 0} max={storePlan ? 10 : 100} step="0.01" required aria-describedby="rate-help" />
      <small id="rate-help">{storePlan ? "8–10% of the seller subtotal, excluding delivery." : "Enter a percentage from 0 to 100."}</small>
    </div>
    </fieldset>
    <fieldset className="cp-fields" disabled={busy || !!created}>
      <legend>Effective dates</legend>
      <p className="cp-span">South African time (SAST). Leave the end date blank for an ongoing plan.</p>
    <label htmlFor="commission-effective-from">Effective from<input id="commission-effective-from" name="effectiveFrom" type="datetime-local" required /></label>
    <label htmlFor="commission-effective-until">End date (exclusive)<input id="commission-effective-until" name="effectiveUntil" type="datetime-local" /></label>
    </fieldset>
    <details className="cp-settings" open>
      <summary>Calculation settings</summary>
      <fieldset className="cp-fields" disabled={busy || !!created}>
    <label htmlFor="commission-calculation-version">Calculation version<input id="commission-calculation-version" name="calculationVersion" defaultValue="commission-v1" required /></label>
    <label htmlFor="commission-rule-code">Platform rule code<input id="commission-rule-code" name="ruleCode" defaultValue="PLATFORM_COMMISSION" required /></label>
    </fieldset>
    </details>
    <div className="cp-footer">
      {!message && !created && <p>{direct
        ? "Save a draft for later, or approve and activate these terms for new orders in the selected period."
        : "Open the saved draft to submit it for review."}</p>}
      {message && <p role="alert">{message}</p>}
      {created ? <>{created.status === "ACTIVE" ? <>
          <p role="status">Plan {created.publicReference} activated for the selected dates.</p>
          {created.scopeKey.startsWith("STORE:") && <Link href={"/admin/stores/" + encodeURIComponent(created.scopeKey.slice(6))}>Continue store setup →</Link>}
        </> : <p role="status">Draft {created.publicReference} created.</p>}
        <Link href={`/admin/commission-plans/${created.id}`}>{created.status === "ACTIVE" ? "View plan →" : "Review draft →"}</Link>
        <button type="reset" onClick={() => { setCreated(null); request.current = null; }}>New draft</button></>
        : <>
          <button type="submit" className={direct ? "underline" : "cp-primary"} disabled={busy}>{busy ? "Saving…" : "Create draft"}</button>
          {direct && <button type="submit" value="activate" className="cp-primary" disabled={busy}>Save and activate</button>}
        </>}
    </div>
  </form>;
}
