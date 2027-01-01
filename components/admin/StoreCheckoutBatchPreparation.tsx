"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

type Candidate = { id: string; name: string };
type Proof = { revision: number; offer: string; price: string };
type Result = Candidate & {
  outcome: "Prepared" | "Awaiting review" | "Already certified" | "Blocked" | "Unconfirmed" | "Approved";
  detail: string;
  proof?: Proof;
};

function pendingProof(value: unknown): Proof | undefined {
  if (!value || typeof value !== "object") return;
  const { status, evidenceType, revision, proofOfferReference: offer, proofPriceVersionReference: price } = value as Record<string, unknown>;
  if (status !== "PENDING_REVIEW" || evidenceType !== "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF" ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof offer !== "string" || !offer.trim() || typeof price !== "string" || !price.trim()) return;
  return { revision, offer, price };
}

function endpointFor(id: string) {
  return "/api/admin/stores/" + encodeURIComponent(id) + "/checkout-certification";
}

export function StoreCheckoutBatchPreparation({ stores, isSuperAdmin = false }: {
  stores: readonly Candidate[];
  isSuperAdmin?: boolean;
}) {
  const [approving, setApproving] = useState<string | null>(null);
  const router = useRouter();
  const [results, setResults] = useState<Result[]>([]);
  const [running, setRunning] = useState(false);
  const [currentStore, setCurrentStore] = useState("");
  const stop = useRef(false);
  const active = useRef(false);

  async function approve(row: Result) {
    if (!isSuperAdmin || !row.proof || active.current || !stores.some(store => store.id === row.id)) return;
    active.current = true;
    setApproving(row.id);
    const expectedRevision = row.proof.revision;
    let result: Result = { ...row, proof: undefined, outcome: "Unconfirmed", detail: "Check the store’s latest status before retrying." };
    try {
      const response = await fetch(endpointFor(row.id), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision }), signal: AbortSignal.timeout(60000),
      });
      const data = await response.json();
      if (response.ok && data.status === "APPROVED" && data.revision === expectedRevision + 1) {
        result = { ...result, outcome: "Approved", detail: "Checkout approved. Open the store to check publication status." };
      } else if (!response.ok && response.status < 500) {
        result = { ...result, outcome: "Blocked", detail: data.error ?? "Review the latest check before approving." };
      }
    } catch {
      // A lost response is not evidence of failure. Require a fresh read before another decision.
    } finally {
      setResults(previous => previous.map(entry => entry.id === row.id ? result : entry));
      setApproving(null);
      active.current = false;
      router.refresh();
    }
  }

  async function prepare() {
    if (active.current) return;
    active.current = true;
    stop.current = false;
    setResults([]);
    setRunning(true);
    try {
      // Sequential requests avoid creating a burst of route-provider calls or
      // overlapping transactional engine proofs. Stop only between stores.
      for (const store of stores) {
        if (stop.current) break;
        setCurrentStore(store.name);
        const endpoint = endpointFor(store.id);
        let result: Result;
        let halt = false;
        try {
          const response = await fetch(endpoint, { cache: "no-store", signal: AbortSignal.timeout(60000) });
          const data = await response.json();
          if (!response.ok) {
            halt = response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500;
            result = { ...store, outcome: "Blocked", detail: data.error ?? "Preflight could not be read." };
          } else if (data.preflight?.preflightReady !== true || data.preflight?.accountStatus !== "ACTIVE") {
            const blockers: string[] = Array.isArray(data.preflight?.capabilityBlockers) ? data.preflight.capabilityBlockers : [];
            result = { ...store, outcome: "Blocked", detail: blockers.map(code => data.preflight.blockerMessages?.[code] ?? code).join("; ") || "Active account or complete checkout setup required." };
          } else if (data.preflight?.independentReviewerStatus === "APPROVED_CURRENT") {
            result = { ...store, outcome: "Already certified", detail: "Current approved evidence retained." };
          } else if (data.preflight?.independentReviewerStatus === "PENDING_INDEPENDENT_REVIEW") {
            const proof = pendingProof(data.certification);
            result = { ...store, outcome: "Awaiting review", proof, detail: "Current review evidence retained." };
          } else {
            const write = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(120000), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "PREFLIGHT" }) });
            const payload = await write.json();
            halt = write.status === 401 || write.status === 403 || write.status === 429 || write.status >= 500;
            result = write.ok && payload.status === "PENDING_REVIEW"
              ? { ...store, outcome: "Prepared", proof: pendingProof(payload), detail: "Check saved for review." }
              : { ...store, outcome: "Blocked", detail: payload.error ?? "Proof was not confirmed. Inspect the individual store." };
          }
        } catch {
          // A network interruption after submission is ambiguous. Do not
          // blindly repeat a potentially successful mutation.
          halt = true;
          result = { ...store, outcome: "Unconfirmed", detail: "Request interrupted. Check the store for recorded evidence before retrying." };
        }
        setResults(previous => [...previous, result]);
        if (halt) break;
      }
    } finally {
      setRunning(false);
      setCurrentStore("");
      active.current = false;
      router.refresh();
    }
  }

  return <div className="space-y-3">
    <p className="text-sm">Prepare checkout proofs for up to {stores.length} active stores on this page. This check preserves current evidence and reports missing requirements. Preparing proofs never takes payment or opens a store.</p>
    {isSuperAdmin && <p className="text-sm font-medium">Review each result before approving it. Approval can open an eligible store to customers immediately.</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" disabled={running || !!approving || !stores.length} onClick={prepare}>Prepare missing checkout proofs</Button>
      {running && <Button type="button" variant="secondary" onClick={() => { stop.current = true; }}>Stop after current store</Button>}
      <span role="status" aria-live="polite" className="text-sm">{running ? `Checking ${currentStore} · ${results.length}/${stores.length} processed` : results.length ? `${results.length} processed` : ""}</span>
    </div>
    {results.length > 0 && <ul className="space-y-2" aria-label="Store checkout proof results">
      {results.map(row => <li key={row.id} className="space-y-2 rounded-lg border p-3 text-sm">
        <Link className="underline" href={`/admin/stores/${encodeURIComponent(row.id)}#checkout-certification`}>{row.name}</Link>
        <p aria-live="polite"><strong>{row.outcome}</strong> — {row.detail}</p>
        {row.proof && <p className="break-all">Offer {row.proof.offer} · Price version {row.proof.price} · Revision {row.proof.revision}</p>}
        {row.proof && isSuperAdmin && stores.some(store => store.id === row.id) &&
          <Button type="button" disabled={running || !!approving} onClick={() => void approve(row)}>
            {approving === row.id ? "Approving…" : "Approve checkout for " + row.name}
          </Button>}
      </li>)}
    </ul>}
  </div>;
}
