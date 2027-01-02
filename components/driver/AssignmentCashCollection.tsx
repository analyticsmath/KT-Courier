"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { createDriverOperationIdStore } from "@/lib/driver-operations/client-operation";
import type { ParcelCashHandover } from "@/lib/services/parcel-cash-handover";

export function AssignmentCashCollection({ orderId, cash, refresh }: {
  orderId: string;
  cash: ParcelCashHandover;
  refresh: () => void;
}) {
  const operations = useRef(createDriverOperationIdStore());
  const sending = useRef(false);
  const [phase, setPhase] = useState<"idle" | "confirm" | "saving" | "recorded">("idle");
  const [error, setError] = useState("");

  async function record() {
    if (cash.state !== "DUE" || phase !== "confirm" || sending.current) return;
    sending.current = true;
    setPhase("saving");
    setError("");
    try {
      const amount = cash.amount;
      const operationId = operations.current.get("collection", { orderId, amount });
      const response = await fetch("/api/driver/orders/" + encodeURIComponent(orderId) + "/cod/collection", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount, operationId }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error ?? "Check the cash record before retrying.");
        setPhase("confirm");
        return;
      }
      if (result.orderId !== orderId || !["COLLECTED", "RECONCILED", "UNDER_RECONCILIATION"].includes(result.status)) {
        setError("Check this order in cash records before handing over the parcel. Do not collect again.");
        setPhase("confirm");
        return;
      }
      setPhase("recorded");
      refresh();
    } catch {
      setError("Receipt unconfirmed. Check cash records or retry this receipt. Do not collect the money again.");
      setPhase("confirm");
    } finally {
      sending.current = false;
    }
  }

  return <section className="mb-4 space-y-2 rounded-xl border p-4 text-sm" aria-label="Cash at delivery">
    {cash.state === "COLLECTED" || phase === "recorded" ?
      <p role="status">Cash recorded. Do not collect again. Continue with recipient verification.</p> :
      cash.state !== "DUE" ?
        <p role="alert">Cash collection is on hold. Contact dispatch before handing over the parcel.</p> :
        <>
          <p>{cash.depositPaid && <>Deposit paid · R {cash.depositPaid}. </>}<strong>Collect R {cash.amount} in cash before handover.</strong></p>
          {phase === "idle" ?
            <Button type="button" onClick={() => setPhase("confirm")}>Record cash received</Button> :
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={phase === "saving"} onClick={() => void record()}>
                {phase === "saving" ? "Recording…" : "I received R " + cash.amount + " in cash"}
              </Button>
              <Button type="button" variant="secondary" disabled={phase === "saving"} onClick={() => setPhase("idle")}>Back</Button>
            </div>}
          {error && <p role="alert">{error}</p>}
        </>}
    <Link className="block underline" href="/driver/cash">View cash records and deposits</Link>
  </section>;
}
