"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Label } from "@/components/ui/Label";

export function ProductReviewSubmission({ opportunities, kind = "PRODUCT" }: {
  opportunities: { id: string; title: string; storeName: string; reference: string }[];
  kind?: "PRODUCT" | "STORE";
}) {
  const router = useRouter();
  const [selected, setSelected] = useState("");
  const [rating, setRating] = useState(5);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const seller = kind === "STORE";
  const prefix = seller ? "seller-review" : "product-review";
  const orderLineId = opportunities.some(item => item.id === selected) ? selected : opportunities[0]?.id ?? "";
  return <div className="space-y-3">
    {opportunities.length ? <form className="space-y-4" onSubmit={async event => {
      event.preventDefault();
      if (busy || !orderLineId) return;
      setBusy(true); setMessage(""); setError("");
      try {
        const response = await fetch("/api/platform/reviews", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(seller ? { type: "STORE", storeOrderId: orderLineId, rating, body } : { type: "PRODUCT", orderLineId, rating, body }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Review could not be saved.");
        setBody(""); setSelected(""); setMessage(seller ? "Your verified seller review has been saved." : "Your verified product review has been saved.");
        router.refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Review could not be saved.");
      } finally { setBusy(false); }
    }}>
      <div>
        <Label htmlFor={`${prefix}-item`}>{seller ? "Delivered store order" : "Delivered item"}</Label>
        <select id={`${prefix}-item`} className="mt-1 w-full rounded-xl border border-[var(--kt-border)] bg-white p-3"
          value={orderLineId} onChange={e => setSelected(e.target.value)} required disabled={busy}>
          {opportunities.map(item => <option key={item.id} value={item.id}>{seller ? item.storeName : `${item.title} — ${item.storeName}`} · {item.reference}</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor={`${prefix}-stars`}>{seller ? "Seller rating" : "Product rating"}</Label>
        <select id={`${prefix}-stars`} className="mt-1 w-full rounded-xl border border-[var(--kt-border)] bg-white p-3"
          value={rating} onChange={e => setRating(Number(e.target.value))} disabled={busy}>
          {[5,4,3,2,1].map(stars => <option key={stars} value={stars}>{stars} of 5 stars</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor={`${prefix}-body`}>{seller ? "Your experience with the seller" : "Your experience with the item"}</Label>
        <textarea id={`${prefix}-body`} className="mt-1 min-h-28 w-full rounded-xl border border-[var(--kt-border)] bg-white p-3 text-sm"
          value={body} onChange={e => setBody(e.target.value)} required minLength={3} maxLength={2000} disabled={busy} />
      </div>
      <Button type="submit" disabled={busy} loading={busy}>{seller ? "Submit seller review" : "Submit product review"}</Button>
    </form> : <p className="text-sm">{seller ? "No delivered store orders are awaiting a seller review." : "No delivered items are awaiting a product review."}</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" className="text-sm text-[var(--kt-red)]">{error}</p>}
  </div>;
}
