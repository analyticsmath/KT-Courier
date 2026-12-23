"use client";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";

import { useState } from "react";
import Link from "next/link";

type Review = {
  publicReference: string;
  commercialFingerprint: string;
  expiresAt: string;
  disclosure: { plan: { displayName: string; description: string; priceAmount: string; currency: string; billingIntervalCount: number; taxTreatment: string }; nextRenewal: string; benefits: Array<{ publicReference: string; benefitType: string; amount: string | null; quantity: number | null }>; policies: Record<string, string> };
};

export function SubscriptionCheckoutForm({ planReference, storeId }: { planReference: string; storeId?: string }) {
  const [review, setReview] = useState<Review | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [operationId, setOperationId] = useState("");
  const base = storeId ? "/api/store/subscription" : "/api/subscriptions/customer";
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await fetch(scopeStoreHref(base + path, storeId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, ...(storeId ? { storeId } : {}) }) });
    const result = await response.json();
    if (!response.ok) throw Error(response.status === 401 ? "Please sign in to continue." : typeof result.error === "string" ? result.error : "Your request could not be completed. Please try again.");
    return result;
  };
  const start = async () => {
    setBusy(true); setError("");
    try {
      const result = await post("/review", { planReference });
      setReview(result.review);
      setOperationId(crypto.randomUUID());
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to review plan."); }
    finally { setBusy(false); }
  };
  const pay = async () => {
    if (!review || !consent || busy) return;
    setBusy(true); setError("");
    try {
      const result = await post("/prepare-payment", { reviewReference: review.publicReference, commercialFingerprint: review.commercialFingerprint, operationId, serviceStartConsent: true });
      const action = result.action?.action;
      if (action?.type !== "REDIRECT_GET") throw Error("Payment is awaiting verification. Check your membership billing page before trying again.");
      const url = new URL(action.url);
      if (url.protocol !== "https:" || !["checkout.paystack.com", "standard.paystack.co"].includes(url.hostname) || url.username || url.password || (url.port && url.port !== "443")) throw Error("Payment destination could not be verified.");
      window.location.assign(url.href);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to prepare payment."); setBusy(false); }
  };
  return <div className="mt-4 space-y-3">
    {!review ? <button type="button" disabled={busy} onClick={start} className="border rounded px-4 py-2 font-semibold disabled:opacity-50">{busy ? "Loading..." : "Review plan"}</button> :
      <div className="space-y-3 border rounded p-4">
        <h3 className="font-semibold">{review.disclosure.plan.displayName}</h3>
        <p>{review.disclosure.plan.description}</p>
        <p className="font-semibold">{review.disclosure.plan.currency} {review.disclosure.plan.priceAmount} every {review.disclosure.plan.billingIntervalCount} month(s), starting today.</p>
        <p>Tax treatment: {review.disclosure.plan.taxTreatment.replaceAll("_", " ")}. The same amount renews monthly until cancellation. Next scheduled renewal: {new Date(review.disclosure.nextRenewal).toLocaleDateString("en-ZA")}.</p>
        <ul className="list-disc pl-5">{review.disclosure.benefits.map(b => <li key={b.publicReference}>{b.benefitType.replaceAll("_", " ")} {b.quantity ?? b.amount ?? ""}</li>)}</ul>
        <p>Review the <Link href="/terms" className="underline" target="_blank">terms</Link> and <Link href="/privacy-policy" className="underline" target="_blank">privacy policy</Link>.</p>
        <label className="flex items-start gap-2"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} disabled={busy} className="mt-1" /> <span>I agree to the displayed monthly charge, recurring card authorization and applicable terms, and request that service starts once payment is verified. I can cancel before the next renewal.</span></label>
        <button type="button" disabled={!consent || busy} onClick={pay} className="border rounded px-4 py-2 font-semibold disabled:opacity-50">{busy ? "Preparing secure payment..." : "Continue to Paystack"}</button>
      </div>}
    {error && <p role="alert" className="text-sm text-[var(--kt-public-text-primary)]">{error}{error.includes("sign in") && <> <Link className="underline" href="/login">Sign in</Link></>}</p>}
  </div>;
}
