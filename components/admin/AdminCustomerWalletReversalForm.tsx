"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

type Grant = Readonly<{ reference: string; amount: string; postedAt: string; eligible: boolean }>;
type Receipt = Readonly<{ journalReference: string; originalJournalReference: string; amount: string; availableBalanceAfter: string; status: "REVERSED" | "REPLAYED" }>;

export function AdminCustomerWalletReversalForm({ customerUserId, grants }: { customerUserId: string; grants: readonly Grant[] }) {
  const router = useRouter();
  const [grantReference, setGrantReference] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const operation = useRef<{ fingerprint: string; id: string } | null>(null);
  const chosen = grants.find(grant => grant.reference === grantReference && grant.eligible);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !chosen) return;
    const payload = { grantReference, reason: reason.trim() };
    const fingerprint = JSON.stringify(payload);
    if (!operation.current || operation.current.fingerprint !== fingerprint) operation.current = { fingerprint, id: crypto.randomUUID() };
    setBusy(true); setError(""); setReceipt(null);
    try {
      const response = await fetch(`/api/admin/users/${encodeURIComponent(customerUserId)}/wallet-credit/reverse`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, operationId: operation.current.id }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "The correction could not be confirmed.");
      const result = data?.correction;
      if (!result || typeof result.journalReference !== "string" || result.originalJournalReference !== grantReference ||
          result.amount !== chosen.amount || typeof result.availableBalanceAfter !== "string" ||
          !["REVERSED", "REPLAYED"].includes(result.status)) throw new Error("Correction receipt not confirmed. Retry with the same details.");
      setReceipt(result as Receipt); setGrantReference(""); setReason(""); operation.current = null;
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The correction could not be confirmed. Retry with the same details.");
    } finally { setBusy(false); }
  }

  return <form onSubmit={event => void submit(event)} className="space-y-5" aria-label="Correct an owner-funded wallet grant">
    <p className="text-sm leading-6 text-[var(--kt-text-soft)]">Reverse an incorrectly issued owner-funded grant in full, only if the ledger proves that credit has not been spent or reserved. Refunds, other earned credit and reserved funds cannot be removed here. The original journal and the financial correction reason remain in the audit trail.</p>
    {grants.length === 0 ? <p className="text-sm">No recent unreversed owner-funded grants.</p> : <>
      <div>
        <label htmlFor="wallet-reversal-grant" className="mb-2 block text-sm font-semibold">Original grant</label>
        <select id="wallet-reversal-grant" required value={grantReference} onChange={e => setGrantReference(e.target.value)} disabled={busy}
          className="w-full rounded-lg border border-[var(--kt-border)] bg-white p-3 text-sm">
          <option value="">Select a grant</option>
          {grants.map(grant => <option key={grant.reference} value={grant.reference} disabled={!grant.eligible}>
            R{grant.amount} · {grant.postedAt.slice(0, 10)} · {grant.reference}{grant.eligible ? "" : " · financial review required"}
          </option>)}
        </select>
      </div>
      <div>
        <label htmlFor="wallet-reversal-reason" className="mb-2 block text-sm font-semibold">Financial correction reason</label>
        <textarea id="wallet-reversal-reason" required minLength={12} maxLength={220} rows={3} value={reason} disabled={busy}
          onChange={e => setReason(e.target.value)} placeholder="Explain why the original grant was incorrect"
          className="w-full rounded-lg border border-[var(--kt-border)] bg-white p-3 text-sm"/>
      </div>
      <button type="submit" disabled={!chosen || busy || reason.trim().length < 12} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-5 py-3 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">
        {busy ? "Confirming correction…" : chosen ? `Reverse R${chosen.amount} grant` : "Reverse selected grant"}
      </button>
    </>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {receipt && <p role="status" aria-live="polite" className="text-sm font-semibold">
      {receipt.status === "REPLAYED" ? "Previously confirmed reversal" : "Reversed"} R{receipt.amount}. Wallet balance: R{receipt.availableBalanceAfter}. Correction journal: {receipt.journalReference}.
    </p>}
  </form>;
}
