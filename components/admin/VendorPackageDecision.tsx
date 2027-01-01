"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

type Props = { storeId: string; offerReference: string; offerVersion: number; revision: string };

export function VendorPackageDecision({ storeId, offerReference, offerVersion, revision }: Props) {
  const router = useRouter();
  const pending = useRef(false);
  const [state, setState] = useState<"ready" | "busy" | "saved" | "stale">("ready");
  const [issue, setIssue] = useState("");
  async function sign() {
    if (pending.current || state !== "ready") return;
    pending.current = true;
    setIssue("");
    setState("busy");
    try {
      const response = await fetch("/api/admin/catalog-packaging-declarations", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25_000),
        body: JSON.stringify({ action: "APPROVE_VENDOR_PACKAGE", storeId, offerReference, offerVersion, revision }),
      });
      const result = await response.json();
      if (!response.ok) {
        setIssue(result.error || "Could not approve the package. Check the latest measurements.");
        setState(response.status === 409 ? "stale" : "ready");
        return;
      }
      if (result.status !== "ACTIVE" || result.offerReference !== offerReference) throw Error();
      setState("saved");
      router.refresh();
    } catch {
      setState("stale");
      setIssue("Approval could not be confirmed. Refresh the store before retrying.");
    } finally {
      pending.current = false;
    }
  }
  return <div className="space-y-2">
    <p>Check the seller’s measurements above. This approves one packed unit for delivery pricing.</p>
    {issue && <p role="alert">{issue}</p>}
    {state === "saved" ? <p role="status">Packaging active. Check the remaining store requirements.</p>
      : state === "stale" ? <Button type="button" variant="secondary" onClick={() => window.location.reload()}>Refresh store</Button>
      : <Button type="button" disabled={state === "busy"} onClick={() => void sign()}>
        {state === "busy" ? "Approving…" : "Approve and activate package"}
      </Button>}
  </div>;
}
