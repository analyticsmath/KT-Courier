"use client";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { useRef, useState } from "react";
type Review = { version: number; amount: string; currency: string; dueAt: string; fingerprint: string; scheduled: boolean; missedPeriod:boolean; readyToPay: boolean; paymentPending: boolean };
const date = (value: string) => new Date(value).toLocaleString("en-ZA", { timeZone:"Africa/Johannesburg", dateStyle:"medium", timeStyle:"short" }) + " SAST";
export function SubscriptionCardReplacement({ reference, storeId }: { reference:string;storeId?: string }) {
  const path = scopeStoreHref((storeId ? "/api/store/subscription/" : "/api/subscriptions/customer/") + encodeURIComponent(reference) + "/update-payment-authority", storeId);
  const [review,setReview] = useState<Review|null>(null), [busy,setBusy] = useState(false), [error,setError] = useState("");
  const operation = useRef<string|null>(null);
  async function load() {
    const response = await fetch(path,{cache:"no-store"}), json = await response.json();
    if(!response.ok) throw new Error(json.error || "Unable to review card replacement.");
    setReview(json);
  }
  async function run(action:"REVIEW"|"SCHEDULE"|"PAY") {
    if (busy) return; setBusy(true);setError("");
    try {
      if(action==="REVIEW") { await load(); return; }
      if(!review) return;
      operation.current ??= crypto.randomUUID();
      const body = action==="PAY" ? {action} : {action,operationId:operation.current,expectedVersion:review.version,fingerprint:review.fingerprint,acknowledged:true};
      const response = await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}), json=await response.json();
      if(!response.ok) throw new Error(json.error || "Unable to update payment authority.");
      if(action==="PAY"){
        if(typeof json.url!=="string") throw new Error("Paystack checkout is unavailable.");
        window.location.assign(json.url);return;
      }
      await load();
    }catch(e){setError(e instanceof Error ? e.message : "Unable to update payment authority.");}finally{setBusy(false);}
  }
  return <div className="mt-3 space-y-2">
    {!review ? <button type="button" className="underline" disabled={busy} onClick={()=>run("REVIEW")}>Change recurring card</button> : <>
      <p>Next invoice: R{review.amount}, due {date(review.dueAt)}.</p>
      {review.scheduled ? <>
        <p>Card replacement is scheduled. No automatic debit will be sent for this invoice. Open Paystack on the due date to pay with your chosen card and authorize future renewals. The stored card changes only after verified payment.</p>
        {review.missedPeriod && <p>The unpaid renewal period ended. Contact support or cancel and review a new membership. No automatic backdated payment is taken.</p>}
        {review.readyToPay && <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>run("PAY")}>{review.paymentPending ? "Continue Paystack payment" : "Pay invoice and authorize new card"}</button>}
        <button type="button" className="underline ml-2" disabled={busy} onClick={()=>run("REVIEW")}>Refresh status</button>
      </> : <>
        <p>Stop the next automatic debit and pay the exact invoice on its due date using Paystack. No charge is made today. A new recurring card authorization is required and benefits will not extend without verified payment.</p>
        <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>run("SCHEDULE")}>Confirm card replacement at next renewal</button>
      </>}
      <button type="button" className="ml-2 underline" disabled={busy} onClick={()=>setReview(null)}>Close</button>
    </>}{error && <p role="alert">{error}</p>}
  </div>;
}
