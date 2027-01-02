"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import type { StoreOwnerGoLiveCommand, StoreOwnerGoLiveResult } from "@/lib/admin/store-owner-go-live.service";

function correctionLink(code?: string): { href: string; label: string } | undefined {
  switch (code) {
    case "BUSINESS_CONTACT_MISSING": case "BUSINESS_CONTACT_REQUIRED":
      return { href: "#business-contacts", label: "Edit business contacts" };
    case "STORE_NAME_MISSING": case "STORE_OWNER_MISSING": case "OWNER_ACCOUNT_NOT_ACTIVE": case "OWNER_EMAIL_NOT_VERIFIED": case "STORE_OWNER_NOT_READY":
      return { href: "#business-account", label: "Review business account" };
    case "UNAPPROVED_SELLER": return { href: "#seller-review", label: "Review seller evidence" };
    case "TRADING_HOURS_REQUIRED": return { href: "#trading-hours", label: "Edit hours" };
    case "MISSING_STREET": case "MISSING_SUBURB": case "MISSING_POSTCODE": case "MISSING_MAP_PROOF":
      return { href: "#manage-pickup-address", label: "Edit collection address" };
    case "COVERAGE_INACTIVE": case "ROUTE_UNVERIFIED": case "SERVICE_INACTIVE":
      return { href: "#collection-coverage", label: "Review delivery coverage" };
    case "POLICY_INACTIVE": return { href: "#settlement-readiness", label: "Review settlement and order policies" };
    case "NO_SELLABLE_OFFER": return { href: "#catalog-readiness", label: "Review products and stock" };
    case "PAYMENT_PROVIDER_NOT_READY": return { href: "/admin/payment-providers", label: "Review payment provider" };
    case "MARKETPLACE_PAYMENT_PAUSED": return { href: "/admin/payment-policies", label: "Review marketplace payment policy" };
    case "CERTIFICATION_STALE": case "CHECKOUT_CERTIFICATION_REQUIRED": case "CERTIFICATION_VERSION_CONFLICT":
      return { href: "#checkout-certification", label: "View technical checkout details" };
    default: return undefined;
  }
}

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
  // Refreshing underneath this panel (for example after editing the pickup
  // address) must never transfer the previous review consent to new facts.
  const reviewVersion = JSON.stringify([expected, proposal?.reference, proposal?.updatedAt, proposal?.eligible, hasCurrentSeller]);
  const [sellerChoice, setSellerChoice] = useState<{ version: string; approve: boolean } | null>(null);
  const approveSeller = sellerChoice?.version === reviewVersion ? sellerChoice.approve : !hasCurrentSeller && Boolean(proposal?.eligible);
  const [confirmedVersion, setConfirmedVersion] = useState<string | null>(null);
  const confirmed = confirmedVersion === reviewVersion;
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
        setSellerChoice({ version: reviewVersion, approve: event.target.checked }); setConfirmedVersion(null);
      }} className="mt-1" />
      <span>Approve the displayed updated seller submission ({proposal.version}) instead of retaining the current approved identity. A change requires a new checkout check and may temporarily hide the store if the check fails.</span>
    </label>}
    {!sellerReady && <p className="text-sm font-medium">A current seller identity or an eligible submission with supporting evidence is required. Use the seller review section above to resolve this.</p>}
    <label className="block text-sm">
      <span className="font-medium">Review note</span>
      <input className="mt-1 w-full rounded-md border px-3 py-2" value={reason}
        minLength={12}
        onChange={event => setReason(event.target.value)} disabled={busy || needsRefresh} maxLength={240}
        placeholder="Record the business details and evidence you checked" />
    </label>
    <label className="flex items-start gap-3 text-sm">
      <input type="checkbox" checked={confirmed} disabled={busy || needsRefresh} onChange={event => setConfirmedVersion(event.target.checked ? reviewVersion : null)} className="mt-1" />
      <span>I have checked the business and collection details, trading hours and the seller information I am approving, including its supporting evidence. I authorise this store to trade once the automated checks pass.</span>
    </label>
    <p className="text-sm text-[var(--kt-text-muted)]">The system checks coverage, the current commission and published products, and verifies checkout without charging a customer. Valid approvals are saved even if a later check needs attention.</p>
    <Button type="button" disabled={busy || needsRefresh || !confirmed || !sellerReady || reason.trim().length < 12} onClick={() => void publish()}>
      {busy ? "Approving and checking checkout…" : alreadyLive ? "Review and confirm live status" : "Approve and go live"}
    </Button>
    {busy && <p role="status" className="text-sm">Checking the store against current delivery and payment configuration. This can take a moment.</p>}
    {error && <p role="alert" className="text-sm font-medium text-red-700">{error}</p>}
    {result && <div role="status" className="space-y-3 rounded-lg border border-[var(--kt-border)] p-4 text-sm">
      <p className="font-semibold">{result.state === "LIVE" ? "Store is live and marketplace card checkout is enabled." :
        result.state === "PAYMENTS_UNAVAILABLE" ? "Store listed — marketplace payments need attention." : "Store requires further attention."}</p>
      {result.coverageRegion && <p>Verified coverage: {result.coverageRegion}</p>}
      {result.completed.length > 0 && <div><p className="font-medium">Completed and saved</p>
        <ul className="mt-2 list-disc space-y-1 pl-5">{result.completed.map(item => <li key={item}>{item}</li>)}</ul>
      </div>}
      {result.blockers.length > 0 && <div><p className="font-medium">What needs attention</p>
        <ul className="mt-2 divide-y divide-[var(--kt-border)]">{result.blockers.map((item, index) => {
          const next = correctionLink(result.blockerCodes?.[index]);
          return <li key={`${index}:${item}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>{item}</span>{next && <a className="font-medium underline underline-offset-4" href={next.href}>{next.label}</a>}
          </li>;
        })}</ul>
      </div>}
    </div>}
    {needsRefresh && <Button type="button" variant="secondary" onClick={() => window.location.reload()}>{result?.state === "LIVE" ? "View updated store" : "Refresh and continue review"}</Button>}
  </div>;
}
