"use client";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
type Option = { fingerprint: string; plan: { reference: string; displayName: string; description: string; priceAmount: string }; benefits: { publicReference: string; benefitType: string; amount: string | null; quantity: number | null; period: string }[] };
type Review = { version: number; effectiveAt: string; nextBillingAt: string; nextAmount: string; plans: Option[]; pending: { displayName: string; price: string } | null };
const date = (x: string) => new Date(x).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg", dateStyle: "medium", timeStyle: "short" }) + " SAST";
export function SubscriptionPlanChange({ reference, storeId }: {reference: string; storeId?: string }) {
  const router = useRouter();
  const [review, setReview] = useState<Review|null>(null), [selected, setSelected] = useState<string>(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [done, setDone] = useState(false);
  const op = useRef<string|null>(null);
  const path = scopeStoreHref((storeId ? "/api/store/subscription/" : "/api/subscriptions/customer/") + encodeURIComponent(reference) + "/change-plan", storeId);
  const plan = review?.plans.find(p => p.plan.reference === selected);
  async function load() {
    setBusy(true); setError("");
    try { const r = await fetch(path, { cache: "no-store" }); const json = await r.json(); if (!r.ok) throw Error(json.error || "Could not review plans."); setReview(json); setSelected(""); op.current = null; }
    catch (e) { setError(e instanceof Error ? e.message : "Could not review plans."); }
    finally { setBusy(false); }
  }
  async function schedule() {
    if (!review || !plan || busy || done) return;
    setBusy(true); setError(""); op.current ??= crypto.randomUUID();
    try {
      const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: op.current, expectedVersion: review.version, targetPlanReference: plan.plan.reference, fingerprint: plan.fingerprint, acknowledged: true }) });
      const result = await r.json(); if (!r.ok) throw Error(result.error || "Plan change was not scheduled.");
      setDone(true); router.refresh();
    } catch(e) { setError(e instanceof Error ? e.message : "Plan change was not scheduled."); }
    finally { setBusy(false); }
  }
  return <div className="mt-3 space-y-2">
    {done ? <p role="status">Plan change scheduled for {review && date(review.effectiveAt)}.</p> : !review ? <button type="button" className="underline" onClick={load} disabled={busy}>Review plan changes</button> : review.pending ? <p>Scheduled: {review.pending.displayName}, R{review.pending.price}/month, from {date(review.effectiveAt)}.</p> : <>
      <p>Your issued invoice remains R{review.nextAmount}, due {date(review.nextBillingAt)}. A replacement plan starts {date(review.effectiveAt)}, after verified payment. No charge today.</p>
      {review.plans.length === 0 ? <p>No compatible replacement plans are currently available.</p> : <>
        <label className="block">New monthly plan<select className="block border rounded px-2 py-2" value={selected} disabled={busy} onChange={e => { setSelected(e.target.value); op.current = null; }}><option value="">Choose a plan</option>{review.plans.map(p => <option key={p.plan.reference} value={p.plan.reference}>{p.plan.displayName} — R{p.plan.priceAmount}</option>)}</select></label>
        {plan && <><p>{plan.plan.description}</p><ul className="list-disc pl-5">{plan.benefits.map(b => <li key={b.publicReference}>{b.benefitType.replaceAll("_"," ")}: {b.quantity ?? b.amount ?? "As specified"} per {b.period}</li>)}</ul><button type="button" className="border rounded px-3 py-2" onClick={schedule} disabled={busy}>Confirm R{plan.plan.priceAmount}/month starting {date(review.effectiveAt)}</button></>}
      </>}
      <button type="button" className="underline" onClick={() => { setReview(null); setError(""); }} disabled={busy}>Close</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
