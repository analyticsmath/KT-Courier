"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

async function post(url: string, payload: Record<string, unknown>) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The request could not be completed.");
}
const buttonClass = "rounded border px-3 py-2 font-semibold disabled:opacity-50";
const fieldClass = "w-full rounded border bg-transparent p-2";

export function ProgrammeDraftForm() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = event.currentTarget; const fields = Object.fromEntries(new FormData(form));
    setBusy(true); setMessage("");
    try { await post("/api/admin/subscription-programs", fields); setMessage("Draft programme created."); form.reset(); router.refresh(); }
    catch(e) { setMessage(e instanceof Error ? e.message : "Unable to create programme."); } finally { setBusy(false); }
  }
  return <form onSubmit={submit} className="grid gap-3">
    <label>Programme code <input name="code" className={fieldClass} pattern="[A-Za-z0-9_-]{3,64}" required /></label>
    <label>Name <input name="name" className={fieldClass} minLength={3} maxLength={100} required /></label>
    <label>Eligible account <select name="subjectType" className={fieldClass}><option value="STORE">Merchant</option><option value="CUSTOMER">Customer</option></select></label>
    <label>Description <textarea name="description" className={fieldClass} maxLength={500}/></label>
    <button className={buttonClass} disabled={busy}>Create draft programme</button>{message && <p role="status">{message}</p>}
  </form>;
}

const benefitOptions = [
  ["DELIVERY_FEE_PERCENT_REDUCTION","Delivery fee percentage reduction","PERCENTAGE","CHECKOUT_REVIEW"],
  ["DELIVERY_FEE_FIXED_REDUCTION","Delivery fee fixed reduction","MONEY","CHECKOUT_REVIEW"],
  ["DELIVERY_FEE_PERIOD_ALLOWANCE","Delivery fee period allowance","MONEY","CHECKOUT_REVIEW"],
  ["INCLUDED_ELIGIBLE_DELIVERY_COUNT","Included eligible deliveries","QUANTITY","CHECKOUT_REVIEW"],
  ["STORE_CATALOG_QUOTA","New product uploads per paid cycle","QUANTITY","STORE_OPERATIONS"],
  ["STORE_ORDER_QUOTA","Store orders per paid cycle","QUANTITY","CHECKOUT_REVIEW"],
  ["STORE_STAFF_QUOTA","Store staff quota","QUANTITY","STORE_OPERATIONS"],
  ["STORE_ANALYTICS_ACCESS","Store analytics access","BOOLEAN","STORE_OPERATIONS"],
  ["STORE_SUPPORT_TIER","Store support access","BOOLEAN","SUPPORT"],
  ["CUSTOMER_SUPPORT_TIER","Customer support access","BOOLEAN","SUPPORT"],
  ["FEATURE_ACCESS","Feature access (as described in approved terms)","BOOLEAN","STORE_OPERATIONS"],
] as const;
type BenefitDraft = { key: number; type: string; value: string };

export function SubscriptionPlanDraftForm({ programmes }: { programmes: { id: string; name: string; subjectType: string }[] }) {
  const router = useRouter();
  const [programId, setProgramId] = useState(programmes[0]?.id ?? "");
  const subject = programmes.find(p => p.id === programId)?.subjectType;
  const [benefits, setBenefits] = useState<BenefitDraft[]>([{ key: 1, type: "", value: "" }]);
  const [nextKey, setNextKey] = useState(2);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [tax, setTax] = useState("NONE");
  const available = benefitOptions.filter(b => subject === "STORE" ? !b[0].startsWith("DELIVERY_") && b[0] !== "INCLUDED_ELIGIBLE_DELIVERY_COUNT" && b[0] !== "CUSTOMER_SUPPORT_TIER" : !b[0].startsWith("STORE_") && b[0] !== "FEATURE_ACCESS");
  function update(key: number, change: Partial<BenefitDraft>) { setBenefits(rows => rows.map(r => r.key === key ? { ...r, ...change } : r)); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = event.currentTarget; const fields = Object.fromEntries(new FormData(form));
    setBusy(true); setMessage("");
    try {
      const payload = benefits.map(row => {
        const selected = available.find(b => b[0] === row.type);
        if (!selected) throw new Error("Select the benefit for every row.");
        return { benefitType: selected[0], valueType: selected[2], permittedConsumingPhase: selected[3], ...(selected[2] === "QUANTITY" ? { quantity: Number(row.value) } : selected[2] === "BOOLEAN" ? {} : { amount: row.value }) };
      });
      await post("/api/admin/subscription-plan-versions", { ...fields, programId, taxTreatment: tax, includedTaxAmount: tax === "INCLUDED" ? fields.includedTaxAmount : null, benefits: payload });
      setMessage("Draft created. Submit it for independent review."); form.reset(); setBenefits([{key: 1, type: "", value: ""}]); setTax("NONE"); router.refresh();
    } catch(e) { setMessage(e instanceof Error ? e.message : "The plan could not be saved."); } finally { setBusy(false); }
  }
  if (!programmes.length) return <p>Create an eligible programme before adding plan versions.</p>;
  return <form onSubmit={submit} className="grid gap-3">
    <label>Programme <select className={fieldClass} value={programId} onChange={e => { setProgramId(e.target.value); setBenefits([{key: 1,type:"",value:""}]); }} required>{programmes.map(p => <option key={p.id} value={p.id}>{p.name} ({p.subjectType})</option>)}</select></label>
    <label>Plan name <input name="displayName" className={fieldClass} required minLength={3} maxLength={100}/></label>
    <label>Short description <input name="shortDescription" className={fieldClass} required minLength={3} maxLength={300}/></label>
    <label>Full approved terms and included services <textarea name="fullDescription" className={fieldClass} required minLength={10} maxLength={6000}/></label>
    <div className="grid gap-3 md:grid-cols-2">
      <label>Monthly price (ZAR) <input name="priceAmount" className={fieldClass} required type="number" min="0.01" step="0.01"/></label>
      <label>Tax treatment <select className={fieldClass} value={tax} onChange={e => setTax(e.target.value)}><option value="NONE">No tax</option><option value="INCLUDED">Tax included</option></select></label>
      {tax === "INCLUDED" && <label>Included tax (ZAR) <input name="includedTaxAmount" required type="number" min="0" step="0.01" className={fieldClass}/></label>}
    </div>
    <div className="grid gap-3 md:grid-cols-2">
      {([["cancellationPolicyVersion","Cancellation policy","subscription-cancellation-v1"],["renewalPolicyVersion","Renewal policy","subscription-renewal-v1"],["dunningPolicyVersion","Dunning policy","subscription-dunning-v1"],["entitlementPolicyVersion","Entitlement policy","subscription-entitlement-v1"],["legalDocumentVersion","Approved membership terms reference",""]] as const).map(([name,label,value]) => <label key={name}>{label}<input name={name} required defaultValue={value} className={fieldClass} maxLength={100}/></label>)}
    </div>
    <fieldset className="grid gap-3 rounded border p-3"><legend className="font-semibold">Benefits per paid billing cycle</legend>
      {benefits.map(row => { const option = available.find(b => b[0] === row.type); return <div key={row.key} className="grid gap-2 border-b pb-3"><label>Benefit<select className={fieldClass} value={row.type} required onChange={e => update(row.key,{type:e.target.value,value:""})}><option value="">Choose benefit</option>{available.map(b => <option key={b[0]} value={b[0]}>{b[1]}</option>)}</select></label>{option && option[2] !== "BOOLEAN" && <label>{option[2] === "QUANTITY" ? "Quantity" : option[2] === "PERCENTAGE" ? "Percentage" : "Amount (ZAR)"}<input className={fieldClass} type="number" required min={option[2]==="QUANTITY" ? "1" : "0.01"} max={option[2]==="PERCENTAGE" ? "100" : undefined} step={option[2]==="QUANTITY" ? "1" : "0.01"} value={row.value} onChange={e => update(row.key,{value:e.target.value})}/></label>}{benefits.length>1 && <button type="button" className="underline justify-self-start" onClick={() => setBenefits(rows=>rows.filter(r=>r.key!==row.key))}>Remove benefit</button>}</div>; })}
      {benefits.length < 12 && <button type="button" className={buttonClass} onClick={() => {setBenefits(rows => [...rows,{key:nextKey,type:"",value:""}]);setNextKey(k=>k+1);}}>Add benefit</button>}
    </fieldset>
    <button className={buttonClass} disabled={busy}>Save draft plan</button>{message && <p role="status">{message}</p>}
  </form>;
}

export function SubscriptionPlanAction({ reference, action }: { reference: string; action: "submit"|"approve"|"activate"|"reject"|"retire" }) {
  const router=useRouter();
  const [busy,setBusy]=useState(false);
  const [reason,setReason]=useState("");
  const [message,setMessage]=useState("");
  async function apply() {
    setBusy(true);setMessage("");
    try { await post("/api/admin/subscription-plan-versions/"+encodeURIComponent(reference)+"/"+action,{ operationId:crypto.randomUUID(), ...(action==="reject"?{rejectionReason:reason}:{}) });router.refresh();setMessage("Plan status updated."); }
    catch(e){setMessage(e instanceof Error?e.message:"The action failed.");}finally{setBusy(false);}
  }
  return <div className="flex flex-wrap items-center gap-2">{action==="reject"&&<input aria-label="Rejection reason" className={fieldClass} placeholder="Reason" value={reason} onChange={e=>setReason(e.target.value)}/>}<button type="button" className={buttonClass} disabled={busy||(action==="reject"&&!reason.trim())} onClick={apply}>{action[0].toUpperCase()+action.slice(1)} plan</button>{message&&<span role="status">{message}</span>}</div>;
}

export function SubscriptionRecoveryAction({ reference }: { reference: string }) {
  const router=useRouter();const [action,setAction]=useState("retry-activation");const [message,setMessage]=useState("");const [busy,setBusy]=useState(false);
  async function apply(){setBusy(true);setMessage("");try{await post("/api/admin/subscription-contracts/"+encodeURIComponent(reference)+"/"+action,{operationId:crypto.randomUUID()});setMessage("Canonical recovery requested. Inspect the reconciliation register for the result.");router.refresh();}catch(e){setMessage(e instanceof Error?e.message:"Recovery failed.");}finally{setBusy(false);}}
  return <div className="flex flex-wrap gap-2 items-center"><select aria-label="Recovery operation" className="rounded border bg-transparent p-2" value={action} onChange={e=>setAction(e.target.value)}>{["retry-activation","retry-settlement","retry-renewal","retry-provider-sync","retry-cancellation","retry-entitlement-reconciliation","rescan"].map(a=><option key={a} value={a}>{a.replaceAll("-"," ")}</option>)}</select><button type="button" className={buttonClass} disabled={busy} onClick={apply}>Run recovery</button>{message&&<p role="status">{message}</p>}</div>;
}
