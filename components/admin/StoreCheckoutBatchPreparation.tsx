"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

type Candidate = { id: string; name: string };
type Result = Candidate & { outcome: "Prepared" | "Awaiting review" | "Already certified" | "Blocked" | "Unconfirmed"; detail: string };

export function StoreCheckoutBatchPreparation({ stores }: { stores: readonly Candidate[] }) {
  const router = useRouter();
  const [results, setResults] = useState<Result[]>([]);
  const [running, setRunning] = useState(false);
  const [currentStore, setCurrentStore] = useState("");
  const stop = useRef(false);
  const active = useRef(false);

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
        const endpoint = "/api/admin/stores/" + encodeURIComponent(store.id) + "/checkout-certification";
        let result: Result;
        let halt = false;
        try {
          const response = await fetch(endpoint, { cache: "no-store" });
          const data = await response.json();
          if (!response.ok) {
            halt = response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500;
            result = { ...store, outcome: "Blocked", detail: data.error ?? "Preflight could not be read." };
          } else if (data.preflight?.independentReviewerStatus === "APPROVED_CURRENT") {
            result = { ...store, outcome: "Already certified", detail: "Current approved evidence retained." };
          } else if (data.preflight?.independentReviewerStatus === "PENDING_INDEPENDENT_REVIEW") {
            result = { ...store, outcome: "Awaiting review", detail: "Current review evidence retained." };
          } else if (data.preflight?.preflightReady !== true || data.preflight?.accountStatus !== "ACTIVE") {
            const blockers: string[] = Array.isArray(data.preflight?.capabilityBlockers) ? data.preflight.capabilityBlockers : [];
            result = { ...store, outcome: "Blocked", detail: blockers.map(code => data.preflight.blockerMessages?.[code] ?? code).join("; ") || "Active account or complete checkout setup required." };
          } else {
            const write = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "PREFLIGHT" }) });
            const payload = await write.json();
            halt = write.status === 401 || write.status === 403 || write.status === 429 || write.status >= 500;
            result = write.ok && payload.status === "PENDING_REVIEW"
              ? { ...store, outcome: "Prepared", detail: "Check saved. Open this store to review the result and approve checkout." }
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
    <p className="text-sm">Prepare checkout proofs for up to {stores.length} active stores on this page. Existing current evidence is preserved; incomplete addresses, pricing or policies are returned as blockers. No payment, approval or store publication is performed.</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" disabled={running || !stores.length} onClick={prepare}>Prepare missing checkout proofs</Button>
      {running && <Button type="button" variant="secondary" onClick={() => { stop.current = true; }}>Stop after current store</Button>}
      <span role="status" aria-live="polite" className="text-sm">{running ? `Checking ${currentStore} · ${results.length}/${stores.length} processed` : results.length ? `${results.length}/${stores.length} processed` : ""}</span>
    </div>
    {results.length > 0 && <ul className="space-y-2" aria-label="Store checkout proof results">
      {results.map(row => <li key={row.id} className="text-sm"><Link className="underline" href={`/admin/stores/${encodeURIComponent(row.id)}`}>{row.name}</Link> — <strong>{row.outcome}</strong>: {row.detail}</li>)}
    </ul>}
  </div>;
}
