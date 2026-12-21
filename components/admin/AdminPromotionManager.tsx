"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { BusinessPromotion } from "@/lib/client-platform/promotion-authoring.service";

type Target = { id: string; label: string; kind: "PRODUCT" | "CATEGORY" | "CUSTOMER" };
const inputClass = "min-h-11 w-full rounded-lg border border-[var(--kt-border)] bg-[var(--kt-surface)] px-3 py-2 text-sm";
const buttonClass = "rounded-lg border border-[var(--kt-border)] px-4 py-2 text-sm font-semibold disabled:opacity-50";

export function AdminPromotionDraftForm({ initial, selectedTargets = [], canTargetCustomers }: { initial?: BusinessPromotion; selectedTargets?: Target[]; canTargetCustomers: boolean }) {
  const router = useRouter();
  const [targets, setTargets] = useState<Target[]>(selectedTargets);
  const [type, setType] = useState<"CATALOG" | "CUSTOMER">("CATALOG");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Target[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef<{ hash: string; id: string } | null>(null);
  const pending = useRef(false);
  const sequence = useRef(0);

  async function search() {
    const seq = ++sequence.current;
    try {
      const r = await fetch(`${type === "CUSTOMER" ? "/api/admin/cashback/customers" : "/api/admin/promotions/targets"}?q=${encodeURIComponent(query.trim())}`, { cache: "no-store" });
      if (!r.ok) throw new Error("Search unavailable.");
      const body = await r.json() as Target[];
      if (seq === sequence.current) setResults(body.map(row => ({ ...row, kind: type === "CUSTOMER" ? "CUSTOMER" : row.kind })));
    } catch { if (seq === sequence.current) setError("Search is unavailable. Please try again."); }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError("");
    const f = new FormData(event.currentTarget);
    const val = (name: string) => String(f.get(name) ?? "").trim();
    try {
      const terms = {
        name: val("name"), description: val("description"), mechanism: val("mechanism"), value: val("value"),
        maximumDiscountAmount: val("maximumDiscountAmount") || null, minimumSubtotal: val("minimumSubtotal") || null,
        proposedBudget: val("proposedBudget"), startsAt: new Date(val("startsAt")+"Z").toISOString(), endsAt: new Date(val("endsAt")+"Z").toISOString(),
        globalLimit: Number(val("globalLimit")), perCustomerLimit: Number(val("perCustomerLimit")),
        channel: val("channel"), coupon: val("coupon") || null, productIds: targets.filter(t => t.kind === "PRODUCT").map(t => t.id),
        categoryIds: targets.filter(t => t.kind === "CATEGORY").map(t => t.id),
        ...(canTargetCustomers ? { customerIds: targets.filter(t => t.kind === "CUSTOMER").map(t => t.id) } : {}),
      };
      // An edited coupon must explicitly contain its new (or original) code;
      // never accidentally transform a masked coupon into an automatic offer.
      if (initial?.couponMasked && !terms.coupon) throw new Error("Enter the original or a new coupon code to edit this coupon.");
      const hash = JSON.stringify(terms);
      if (requestId.current?.hash !== hash) requestId.current = { hash, id: crypto.randomUUID() };
      const draft = { ...terms, requestId: requestId.current.id };
      const r = await fetch(initial ? `/api/admin/promotions/${encodeURIComponent(initial.reference)}` : "/api/admin/promotions", {
        method: initial ? "PATCH" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(initial ? { draft, expectedRevision: initial.revision } : draft),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || "Campaign could not be saved.");
      router.push(`/admin/promotions/${encodeURIComponent(body.reference)}`); router.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Campaign could not be saved."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <form onSubmit={submit} className="space-y-4">
    <p className="text-sm">Create a marketplace coupon or automatic discount. Saving a draft does not issue money or activate checkout. Platform coupons require independent review and a separate approved budget.</p>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>Campaign name<input name="name" className={inputClass} defaultValue={initial?.name} minLength={3} maxLength={120} required /></label>
      <label>Discount type<select name="mechanism" className={inputClass} defaultValue={initial?.mechanism ?? "PERCENTAGE"}><option value="PERCENTAGE">Percentage</option><option value="FIXED_AMOUNT">Fixed amount (R)</option></select></label>
      {[
        ["value","Discount value",initial?.value,true],
        ["maximumDiscountAmount","Maximum discount per order (R)",initial?.maximumDiscountAmount,false],
        ["minimumSubtotal","Minimum eligible subtotal (R)",initial?.minimumSubtotal,false],
        ["proposedBudget","Proposed total budget (R)",initial?.proposedBudget,true],
      ].map(([name,label,value,required]) => <label key={String(name)}>{label}<input name={String(name)} className={inputClass} type="number" min="0.01" step="0.01" defaultValue={String(value ?? "")} required={Boolean(required)} /></label>)}
      <label>Start (UTC)<input name="startsAt" className={inputClass} type="datetime-local" defaultValue={initial?.startsAt.slice(0,16)} required /></label>
      <label>End (UTC)<input name="endsAt" className={inputClass} type="datetime-local" defaultValue={initial?.endsAt.slice(0,16)} required /></label>
      <label>Overall use limit<input name="globalLimit" className={inputClass} type="number" min={1} max={1000000} defaultValue={initial?.globalLimit ?? 100} required /></label>
      <label>Uses per customer<input name="perCustomerLimit" className={inputClass} type="number" min={1} max={1000} defaultValue={initial?.perCustomerLimit ?? 1} required /></label>
      <label>Order channel<select name="channel" className={inputClass} defaultValue={initial?.channel ?? "MARKETPLACE"}><option value="MARKETPLACE">Marketplace</option><option value="PARCEL">Parcel delivery</option><option value="BOTH">Both</option></select></label>
      <p className="text-sm sm:col-span-2">Parcel coupons require a code. They reduce the pre-VAT delivery fee and the driver commission basis on new bookings; a minimum R2 pre-VAT fare remains payable and existing orders are unchanged. Limits and approved budget are shared across both channels.</p>
      <label>Coupon code (blank for automatic marketplace promotions)<input name="coupon" className={inputClass} pattern="[A-Za-z0-9]{6,32}" autoComplete="off" maxLength={32} placeholder={initial?.couponMasked ?? "Optional"} /></label>
      <label className="sm:col-span-2">Customer-facing terms<textarea name="description" className={inputClass} minLength={10} maxLength={1000} rows={3} defaultValue={initial?.description} required /></label>
    </div>
    <fieldset className="rounded-lg border border-[var(--kt-border)] p-3 space-y-2">
      <legend>Eligibility and catalog targets</legend>
      <p className="text-sm">No catalog selections means all eligible marketplace products. No selected customers means all eligible customers.</p>
      <div className="flex flex-wrap gap-2">
        <select className={inputClass} aria-label="Search target type" value={type} onChange={e => { ++sequence.current; setType(e.target.value as "CATALOG" | "CUSTOMER"); setResults([]); }}><option value="CATALOG">Products and categories</option>{canTargetCustomers && <option value="CUSTOMER">Customers</option>}</select>
        <input aria-label="Target search" className={inputClass} value={query} onChange={e => setQuery(e.target.value)} />
        <button type="button" className={buttonClass} disabled={query.trim().length < 2} onClick={search}>Search</button>
      </div>
      {results.map(row => <label key={`${row.kind}:${row.id}`} className="flex gap-2 text-sm"><input type="checkbox" checked={targets.some(t => t.kind===row.kind && t.id===row.id)} onChange={e => setTargets(prev => e.target.checked ? [...prev,row] : prev.filter(t => !(t.kind===row.kind && t.id===row.id)))} />{row.label} ({row.kind.toLowerCase()})</label>)}
      <p className="font-semibold text-sm">{targets.length} selected targets</p>
      {targets.map(row => <button key={`${row.kind}:${row.id}`} type="button" className="mr-3 underline text-sm" onClick={() => setTargets(prev => prev.filter(t => !(t.kind===row.kind && t.id===row.id)))}>Remove {row.label}</button>)}
    </fieldset>
    {error && <p role="alert" className="text-red-600 text-sm">{error}</p>}
    <button className={buttonClass} disabled={busy}>{busy ? "Saving…" : initial ? "Save changes" : "Create draft"}</button>
  </form>;
}

type Action = { endpoint: string; label: string };
export function AdminPromotionActions({ reference, actions, proposedBudget }: { reference: string; actions: Action[]; proposedBudget: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const pending = useRef(false);
  async function act(action: Action) {
    if (pending.current) return;
    if (action.endpoint === "approve-initial-budget" && !window.confirm(`Approve the independently reviewed R ${proposedBudget} maximum budget?`)) return;
    if (action.endpoint === "end" && !window.confirm("End this campaign? New redemptions will stop.")) return;
    if (action.endpoint === "reject" && reason.trim().length < 10) { setError("Enter a review reason of at least 10 characters."); return; }
    pending.current = true; setBusy(true); setError("");
    try {
      const r = await fetch(`/api/admin/promotions/${encodeURIComponent(reference)}/${action.endpoint}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action.endpoint === "reject" ? { reason } : {}),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || "This action is not available.");
      router.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "This action is not available."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <div className="space-y-3">
    {actions.some(action => action.endpoint === "reject") && <label>Review reason (for rejection)<textarea className={inputClass} value={reason} onChange={e => setReason(e.target.value)} maxLength={1000} /></label>}
    <div className="flex flex-wrap gap-3">{actions.map(action => <button key={action.endpoint} type="button" className={buttonClass} disabled={busy} onClick={() => act(action)}>{action.label}</button>)}</div>
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
  </div>;
}
