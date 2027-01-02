"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import type { StoreOwnerGoLiveCommand, StoreOwnerGoLiveResult } from "@/lib/admin/store-owner-go-live.service";

type ProposalChoice = { reference: string; updatedAt: string; version: string; eligible: boolean };

export function StoreOwnerGoLivePanel({ storeId, expected, proposal, hasCurrentSeller, alreadyLive }: {
  storeId: string;
  expected: StoreOwnerGoLiveCommand["expected"];
  proposal: ProposalChoice | null;
  hasCurrentSeller: boolean;
  alreadyLive: boolean;
}) {
  const router = useRouter();
  const pending = useRef(false);
  const [approveSeller, setApproveSeller] = useState(!hasCurrentSeller && Boolean(proposal?.eligible));
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<StoreOwnerGoLiveResult | null>(null);
  const [error, setError] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const sellerReady = hasCurrentSeller || (approveSeller && proposal?.eligible);
  async function publish() {
    if (pending.current || needsRefresh || !confirmed || !sellerReady || reason.trim().length < 12) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const body: StoreOwnerGoLiveCommand = {
        expected, confirmReview: true, reason: reason.trim(),
        ...(approveSeller && proposal?.eligible ? {
          sellerReview: {
            action: "APPROVE", proposalReference: proposal.reference,
            expectedUpdatedAt: proposal.updatedAt, operationId: crypto.randomUUID(),
            reason: reason.trim(), confirmIndependentReview: true,
          },
        } : {}),
      };
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}/go-live`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(125_000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !["LIVE", "NOT_READY", "PAYMENTS_UNAVAILABLE"].includes(data.state)) {
        setError(data?.error ?? "Publication could not be confirmed. Check the saved status before retrying.");
        return;
      }
      setResult(data);
    } catch {
      setError("The result could not be confirmed. Refresh the store to see which approvals were saved before retrying.");
    } finally {
      setBusy(false);
      pending.current = false;
      setNeedsRefresh(true);
      router.refresh();
    }
  }

  return <div className="space-y-4 border-t pt-5">
    {proposal && hasCurrentSeller && <label className="flex items-start gap-3 text-sm">
      <input type="checkbox" disabled={busy || needsRefresh || !proposal.eligible} checked={approveSeller} onChange={event => {
        setApproveSeller(event.target.checked); setConfirmed(false);
      }} className="mt-1" />
      <span>Approve the displayed updated seller submission ({proposal.version}) instead of retaining the current approved identity. A change requires a new checkout check and may temporarily hide the store if the check fails.</span>
    </label>}
    {!sellerReady && <p className="text-sm font-medium">A current seller identity or an eligible submission with supporting evidence is required. Use the seller review section above to resolve this.</p>}
    <label className="block text-sm">
      <span className="font-medium">Review note</span>
      <input className="mt-1 w-full rounded-md border px-3 py-2" value={reason}
        onChange={event => setReason(event.target.value)} disabled={busy || needsRefresh} maxLength={240}
        placeholder="Record the business details and evidence you checked" />
    </label>
    <label className="flex items-start gap-3 text-sm">
      <input type="checkbox" checked={confirmed} disabled={busy || needsRefresh} onChange={event => setConfirmed(event.target.checked)} className="mt-1" />
      <span>I have checked the business and collection details, trading hours and the seller information I am approving, including its supporting evidence. I authorise this store to trade once the automated checks pass.</span>
    </label>
    <p className="text-sm text-[var(--kt-text-muted)]">The system checks coverage, the current commission and published products, and verifies checkout without charging a customer. Valid approvals are saved even if a later check needs attention.</p>
    <Button type="button" disabled={busy || needsRefresh || !confirmed || !sellerReady || reason.trim().length < 12} onClick={() => void publish()}>
      {busy ? "Approving and checking checkout…" : alreadyLive ? "Review and confirm live status" : "Approve and go live"}
    </Button>
    {busy && <p role="status" className="text-sm">Checking the store against current delivery and payment configuration. This can take a moment.</p>}
    {error && <p role="alert" className="text-sm font-medium text-red-700">{error}</p>}
    {result && <div role="status" className="space-y-2 text-sm">
      <p className="font-semibold">{result.state === "LIVE" ? "Store is live and marketplace card checkout is enabled." :
        result.state === "PAYMENTS_UNAVAILABLE" ? "Store listed — marketplace payments need attention." : "Store requires further attention."}</p>
      {result.coverageRegion && <p>Verified coverage: {result.coverageRegion}</p>}
      {result.completed.length > 0 && <ul className="list-disc space-y-1 pl-5">{result.completed.map(item => <li key={item}>{item}</li>)}</ul>}
      {result.blockers.length > 0 && <ul className="list-disc space-y-1 pl-5">{result.blockers.map(item => <li key={item}>{item}</li>)}</ul>}
    </div>}
    {needsRefresh && <Button type="button" variant="secondary" onClick={() => window.location.reload()}>Refresh store review</Button>}
  </div>;
}
