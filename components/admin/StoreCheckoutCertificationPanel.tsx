"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";

type StageResult = {
  stage: string;
  passed: boolean;
  summary: string;
  durationMs: number;
};

type Certification = {
  status: string;
  revision: number;
  preparedAt: Date | string;
  approvedAt: Date | string | null;
  expiresAt: Date | string;
  preparedByUserId: string;
  approvedByUserId: string | null;
  routeEvidenceReference: string;
  routeEvidenceDigest: string | null;
  checkoutEvidenceReference: string;
  checkoutEvidenceDigest: string | null;
  evidenceType?: string | null;
  engineProofReference?: string | null;
  engineProofDigest?: string | null;
  engineProofSuiteSha?: string | null;
  policyFingerprint?: string | null;
  sourceCommerceReadinessRevision?: number | null;
  globalPolicyRevision?: number | null;
  proofOfferReference?: string | null;
  proofPriceVersionReference?: string | null;
  stageResults?: unknown;
} | null;

function normalizeStages(value: unknown): StageResult[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is StageResult =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as StageResult).stage === "string" &&
      typeof (item as StageResult).passed === "boolean" &&
      typeof (item as StageResult).summary === "string",
  );
}

export function StoreCheckoutCertificationPanel({
  storeId, initial, initialNeedsRenewal = false, currentAdminUserId, isSuperAdmin = false,
}: { storeId: string; initial: Certification; initialNeedsRenewal?: boolean; isSuperAdmin?: boolean; currentAdminUserId?: string }) {
  const router = useRouter();
  const [status, setStatus] = useState(initialNeedsRenewal ? "RENEWAL_REQUIRED" : initial?.status ?? "NOT_SUBMITTED");
  const [revision, setRevision] = useState(initial?.revision ?? 0);
  const [preparedByUserId, setPreparedByUserId] = useState(initial?.preparedByUserId ?? null);
  const [evidenceType, setEvidenceType] = useState(initial?.evidenceType ?? null);
  const [engineProofRef, setEngineProofRef] = useState(initial?.engineProofReference ?? null);
  const [engineProofDigest, setEngineProofDigest] = useState(initial?.engineProofDigest ?? null);
  const [engineProofSuiteSha, setEngineProofSuiteSha] = useState(initial?.engineProofSuiteSha ?? null);
  const [proofOfferRef, setProofOfferRef] = useState(initial?.proofOfferReference ?? null);
  const [proofPriceRef, setProofPriceRef] = useState(initial?.proofPriceVersionReference ?? null);
  const [stages, setStages] = useState<StageResult[]>(normalizeStages(initial?.stageResults));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [preflightNote, setPreflightNote] = useState("");
  const [data, setData] = useState({
    routeEvidenceReference: "",
    routeEvidenceDigest: "",
    checkoutEvidenceReference: "",
    checkoutEvidenceDigest: "",
    reviewNote: "",
  });
  const endpoint = "/api/admin/stores/" + encodeURIComponent(storeId) + "/checkout-certification";

  async function submit(action: "prepare" | "prepare_preflight" | "approve", approveAfterCheck = false) {
    if (busy) return;
    const note = preflightNote.trim();
    if (action === "prepare_preflight" && note && note.length < 24) {
      setError("Enter at least 24 characters for the optional review note, or leave it empty.");
      return;
    }
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: action === "approve" ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          action === "prepare"
            ? data
            : action === "prepare_preflight"
              ? { mode: "PREFLIGHT", ...(note ? { reviewNote: note } : {}) }
              : { expectedRevision: revision },
        ),
      });
      const payload = await response.json();
      if (!response.ok) throw Error(payload.error ?? "Certification cannot proceed.");
      // The server's status is authoritative. No client-side promotion to Live.
      setStatus(payload.status);
      setRevision(payload.revision);
      if (action !== "approve") setPreparedByUserId(currentAdminUserId ?? null);
      if (payload.engineProof) {
        setEvidenceType(payload.evidenceType ?? "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF");
        setEngineProofRef(payload.engineProof.engineProofReference ?? null);
        setEngineProofDigest(payload.engineProof.engineProofDigest ?? null);
        setEngineProofSuiteSha(payload.engineProof.suiteSha ?? null);
        setProofOfferRef(payload.proofOfferReference ?? payload.engineProof.proofOfferReference ?? null);
        setProofPriceRef(payload.proofPriceVersionReference ?? payload.engineProof.proofPriceVersionReference ?? null);
        setStages(normalizeStages(payload.engineProof.stageResults));
      } else if (action === "prepare") {
        setEvidenceType("CONFIGURATION_CAPABILITY_PREFLIGHT");
        setEngineProofRef(null);
        setEngineProofDigest(null);
        setEngineProofSuiteSha(null);
        setProofOfferRef(null);
        setProofPriceRef(null);
        setStages([]);
      }
      if (approveAfterCheck && isSuperAdmin && action === "prepare_preflight" &&
          payload.status === "PENDING_REVIEW" && payload.engineProof && Number.isInteger(payload.revision)) {
        // Use only the exact revision returned by the real checkout run. On
        // failure the pending version remains available for explicit review.
        const decision = await fetch(endpoint, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedRevision: payload.revision }),
        });
        const result = await decision.json();
        if (!decision.ok || result.status !== "APPROVED" || result.revision !== payload.revision + 1) {
          throw Error(result.error ?? "Check saved. Review the latest result before approving.");
        }
        setRevision(result.revision);
        setStatus(result.status);
      }
      setNotice(action === "prepare"
        ? "Manual evidence recorded for reference only. Run the real-source checkout capability proof before requesting approval."
        : action === "prepare_preflight"
          ? "Checkout check saved. Review the result before approval."
          : "");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update certification.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <p className="text-sm leading-6">
        This checks the pickup, route, stock and price without charging a customer.
        {isSuperAdmin ? " You can approve the result yourself. Eligible active stores can become public immediately." : " Another authorised administrator reviews your result."}
      </p>
      <p className="text-sm font-semibold">Checkout status · {status.replaceAll("_", " ")}</p>
      <details>
        <summary className="cursor-pointer text-sm">Check details and receipts</summary>
        <dl className="mt-3 grid gap-3 sm:grid-cols-2 text-sm">
        <div><dt>Revision</dt><dd>{revision}</dd></div>
        {evidenceType ? <div><dt>Trusted provenance</dt><dd className="font-semibold">{evidenceType.replaceAll("_", " ")}</dd></div> : null}
        {engineProofRef ? (
          <div>
            <dt>Engine proof receipt</dt>
            <dd className="break-all font-mono text-xs">{engineProofRef}</dd>
            {engineProofDigest ? <dd className="break-all text-xs">Digest: {engineProofDigest.slice(0, 24)}…</dd> : null}
            {engineProofSuiteSha ? <dd className="break-all text-xs">Suite SHA: {engineProofSuiteSha.slice(0, 16)}…</dd> : null}
            {proofOfferRef ? <dd className="break-all text-xs">Proof offer: {proofOfferRef}{proofPriceRef ? ` (${proofPriceRef})` : ""}</dd> : null}
          </div>
        ) : null}
        {initial?.routeEvidenceReference ? <div><dt>Route receipt</dt><dd className="break-all">{initial.routeEvidenceReference}</dd>
          <dd className="break-all text-xs">SHA-256: {initial.routeEvidenceDigest ?? "Legacy receipt without retained digest"}</dd></div> : null}
        {initial?.checkoutEvidenceReference ? <div><dt>Checkout receipt</dt><dd className="break-all">{initial.checkoutEvidenceReference}</dd>
          <dd className="break-all text-xs">SHA-256: {initial.checkoutEvidenceDigest ?? "Legacy receipt without retained digest"}</dd></div> : null}
        {initial?.expiresAt ? <div><dt>Valid until</dt><dd>{new Date(initial.expiresAt).toLocaleDateString("en-ZA")}</dd></div> : null}
        </dl>
      </details>
      {stages.length > 0 ? (
        <div className="rounded-lg border border-slate-200 p-3 text-xs space-y-1.5" data-testid="engine-proof-stages">
          <p className="font-semibold text-sm">Disposable Checkout Engine Proof Stages</p>
          <ul className="space-y-1">
            {stages.map((stage) => (
              <li key={stage.stage} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className={stage.passed ? "font-semibold text-emerald-700" : "font-semibold text-red-700"}>
                    {stage.passed ? "PASS" : "FAIL"}
                  </span>{" "}
                  <span className="font-mono">{stage.stage}</span> — {stage.summary}
                </span>
                <span className="text-slate-500">{stage.durationMs}ms</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {status !== "APPROVED" ? (
        <div className="space-y-4">
          <form className="grid gap-3" onSubmit={e => { e.preventDefault(); void submit("prepare_preflight", isSuperAdmin && (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "sign"); }}>
            <div>
              <Label htmlFor="cert-preflight-note">Optional review note (leave blank to use the generated note)</Label>
              <textarea id="cert-preflight-note" value={preflightNote} minLength={24} maxLength={2000}
                onChange={e => setPreflightNote(e.target.value)} className="min-h-20 w-full rounded-xl border border-[var(--kt-border)] p-3 text-sm" />
            </div>
            {isSuperAdmin && (status !== "PENDING_REVIEW" || evidenceType !== "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF") && <Button type="submit" value="sign" disabled={busy} loading={busy}>Check and approve checkout</Button>}
            <Button type="submit" variant="secondary" disabled={busy}>
              {isSuperAdmin ? (status === "PENDING_REVIEW" ? "Run a fresh check" : "Run check only") : "Run checkout check and submit for review"}
            </Button>
          </form>
          {!(status === "PENDING_REVIEW" && evidenceType === "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF") ? (
            <details className="rounded-lg border border-[var(--kt-border)] p-3">
              <summary className="cursor-pointer text-sm font-semibold">Optional legacy manual evidence (not sufficient for Live)</summary>
              <p className="mt-2 text-sm">Only use these fields for authentic existing evidence. The real-source proof above is always required for certification.</p>
              <form className="mt-4 grid gap-4" onSubmit={e => { e.preventDefault(); void submit("prepare"); }}>
          <div>
            <Label htmlFor="cert-route-ref">Verified staging route reference</Label>
            <Input id="cert-route-ref" value={data.routeEvidenceReference} minLength={12} maxLength={160} required
              onChange={e => setData(previous => ({ ...previous, routeEvidenceReference: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="cert-route-digest">Route receipt SHA-256</Label>
            <Input id="cert-route-digest" value={data.routeEvidenceDigest} pattern="[a-f0-9]{64}" required maxLength={64}
              onChange={e => setData(previous => ({ ...previous, routeEvidenceDigest: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="cert-paid-ref">Verified staging paid checkout / order reference</Label>
            <Input id="cert-paid-ref" value={data.checkoutEvidenceReference} minLength={12} maxLength={160} required
              onChange={e => setData(previous => ({ ...previous, checkoutEvidenceReference: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="cert-paid-digest">Paid checkout receipt SHA-256</Label>
            <Input id="cert-paid-digest" value={data.checkoutEvidenceDigest} pattern="[a-f0-9]{64}" maxLength={64} required
              onChange={e => setData(previous => ({ ...previous, checkoutEvidenceDigest: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="cert-review-note">Staging route, payment, inventory and trading-hours review</Label>
            <textarea id="cert-review-note" value={data.reviewNote} minLength={24} maxLength={2000} required
              onChange={e => setData(previous => ({ ...previous, reviewNote: e.target.value }))}
              className="min-h-28 w-full rounded-xl border border-[var(--kt-border)] p-3 text-sm" />
          </div>
                <Button type="submit" variant="secondary" disabled={busy} loading={busy}>Submit manual route &amp; checkout certification for review</Button>
              </form>
            </details>
          ) : null}
        </div>
      ) : null}
      {status === "PENDING_REVIEW" && evidenceType !== "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF" ? (
        <p role="status" className="text-sm">This evidence cannot be approved for a live storefront. Run the real-source checkout capability proof and submit it for review.</p>
      ) : null}
      {status === "PENDING_REVIEW" && evidenceType === "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF" ? (
        <div className="space-y-2">
          {!isSuperAdmin && currentAdminUserId && preparedByUserId === currentAdminUserId ? (
            <p role="status" className="text-sm font-medium text-amber-800">
              You prepared this capability proof. Dual-control requires a different administrator (holding <code className="font-mono">stores.approve</code> and <code className="font-mono">orders.read</code>) to independently approve it.
            </p>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            disabled={busy || Boolean(!isSuperAdmin && currentAdminUserId && preparedByUserId === currentAdminUserId)}
            loading={busy}
            onClick={() => void submit("approve")}
          >
            Approve checkout
          </Button>
        </div>
      ) : null}
      {error && <p role="alert" className="text-sm font-semibold text-[var(--kt-red)]">{error}</p>}
      {status === "APPROVED" && (
        <p role="status" className="text-sm">Checkout approved. Check the store’s public status above.</p>
      )}
      {status === "PENDING_REVIEW" && evidenceType === "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF" && (
        <p role="status" className="text-sm">Checkout check saved. Review the result before approval.</p>
      )}
      {notice && status !== "APPROVED" && !(status === "PENDING_REVIEW" && evidenceType === "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF") && <p role="status" className="text-sm">{notice}</p>}
    </div>
  );
}
