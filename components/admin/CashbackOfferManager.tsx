"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Customer = { id: string; label: string };
const fieldClass = "min-h-11 w-full rounded-lg border border-[var(--kt-border)] bg-[var(--kt-surface)] p-2 text-sm";
const buttonClass = "rounded-lg border border-[var(--kt-border)] px-3 py-2 text-sm font-semibold disabled:opacity-50";
export function CashbackDraftForm({ canTarget }: { canTarget: boolean }) {
  const router = useRouter();
  const requestId = useRef<{ signature: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [targeted, setTargeted] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Customer[]>([]);
  const [selected, setSelected] = useState<Customer[]>([]);
  const pending = useRef(false);
  const searchSequence = useRef(0);
  async function search() {
    const seq = ++searchSequence.current;
    try {
      const response = await fetch(`/api/admin/cashback/customers?q=${encodeURIComponent(query)}`, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const customers = await response.json();
      if (seq === searchSequence.current) setResults(customers);
    } catch { if (seq === searchSequence.current) setError("Customer search is unavailable."); }
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    setError("");
    if (targeted && !selected.length) { setError("Select at least one customer."); return; }
    pending.current = true;
    setBusy(true);
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    const field = (name: string) => String(form.get(name) ?? "");
    try {
      const terms = {
        name: field("name"), description: field("description"), mechanism: field("mechanism"),
        value: field("value"), minimumAmount: field("minimumAmount"), maximumAmount: field("maximumAmount"), approvedBudget: field("approvedBudget"),
        perCustomerLimit: Number(field("perCustomerLimit")), customerIds: targeted ? selected.map(item => item.id) : [],
        startsAt: new Date(field("startsAt") + "Z").toISOString(), endsAt: new Date(field("endsAt") + "Z").toISOString(),
      };
      const signature = JSON.stringify(terms);
      if (requestId.current?.signature !== signature) requestId.current = { signature, id: crypto.randomUUID() };
      const response = await fetch("/api/admin/cashback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...terms, operationId: requestId.current.id }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Could not save draft.");
      requestId.current = null;
      setSelected([]); setTargeted(false); setResults([]);
      formEl.reset();
      router.refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save draft."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <form onSubmit={submit} className="space-y-4">
    <p className="text-sm text-[var(--kt-text-soft)]">Choose campaign terms and a budget. A separate administrator must approve this draft; activation requires current commercial authorization. Eligible net verified external spend excludes VAT, refunds and wallet-funded amounts.</p>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>Offer name<input className={fieldClass} name="name" required minLength={3} maxLength={120} /></label>
      <label>Reward type<select className={fieldClass} name="mechanism"><option value="PERCENTAGE">Percentage</option><option value="FIXED_AMOUNT">Fixed amount (ZAR)</option></select></label>
      {[
        ["value","Reward value (% or R)","0.01"],
        ["minimumAmount","Minimum net spend (R)","0"],
        ["maximumAmount","Maximum cashback per order (R)","0.01"],
        ["approvedBudget","Total proposed budget (R)","0.01"],
      ].map(([name, label, min]) => <label key={name}>{label}<input className={fieldClass} name={name} type="number" step="0.01" min={min} max="99999999.99" required /></label>)}
      <label>Maximum awards per customer<input className={fieldClass} name="perCustomerLimit" type="number" min={1} max={1000} step={1} defaultValue={1} required /></label>
      <label>Start (UTC)<input className={fieldClass} name="startsAt" type="datetime-local" required /></label>
      <label>End (UTC)<input className={fieldClass} name="endsAt" type="datetime-local" required /></label>
      <label className="sm:col-span-2">Customer-facing terms<textarea className={fieldClass} name="description" rows={3} minLength={10} maxLength={1000} required /></label>
    </div>
    <fieldset className="space-y-2 rounded-lg border border-[var(--kt-border)] p-3">
      <legend>Eligible customers</legend>
      <label className="flex gap-2"><input type="radio" name="audience" checked={!targeted} onChange={() => setTargeted(false)} />All active customers</label>
      {canTarget && <label className="flex gap-2"><input type="radio" name="audience" checked={targeted} onChange={() => setTargeted(true)} />Selected customers</label>}
      {targeted && <div>
        <label htmlFor="cashback-customer-search">Find customer by name or email</label>
        <div className="flex gap-2"><input id="cashback-customer-search" className={fieldClass} value={query} onChange={e => setQuery(e.target.value)} /><button type="button" className={buttonClass} onClick={search} disabled={query.trim().length < 2}>Search</button></div>
        {results.map(item => <label key={item.id} className="flex items-center gap-2 py-1 text-sm"><input type="checkbox" checked={selected.some(row => row.id === item.id)} onChange={e => setSelected(prev => e.target.checked ? [...prev, item] : prev.filter(row => row.id !== item.id))} />{item.label}</label>)}
        <p className="font-semibold text-sm">{selected.length} selected</p>
        {selected.map(item => <button key={item.id} type="button" className="mr-2 text-sm underline" onClick={() => setSelected(prev => prev.filter(row => row.id !== item.id))}>Remove {item.label}</button>)}
      </div>}
    </fieldset>
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    <button className={buttonClass} disabled={busy}>{busy ? "Saving…" : "Create draft"}</button>
  </form>;
}

export function CashbackOfferActions({ reference, status, canApprove, canActivate, canEnd }: { reference: string; status: string; canApprove: boolean; canActivate: boolean; canEnd: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(action: "APPROVE" | "ACTIVATE" | "END") {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/admin/cashback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, reference }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Request not applied.");
      router.refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "Request not applied."); }
    finally { setBusy(false); }
  }
  return <div className="flex flex-wrap gap-2">
    {canApprove && status === "DRAFT" && <button type="button" disabled={busy} className={buttonClass} onClick={() => act("APPROVE")}>Approve terms</button>}
    {canActivate && status === "APPROVED" && <button type="button" disabled={busy} className={buttonClass} onClick={() => act("ACTIVATE")}>Activate</button>}
    {canEnd && status !== "ENDED" && <button type="button" disabled={busy} className={buttonClass} onClick={() => act("END")}>End offer</button>}
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
  </div>;
}
