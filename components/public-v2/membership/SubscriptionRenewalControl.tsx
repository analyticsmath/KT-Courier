"use client";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

export function SubscriptionRenewalControl({ reference, storeId, version, status, paidThrough, price, canResume }: { reference: string; storeId?: string; version: number; status: "ACTIVE" | "PAUSED"; paidThrough: string; price: string; canResume: boolean }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const operation = useRef<string | null>(null);
  const pausing = status === "ACTIVE";
  const action = pausing ? "pause" : "resume";
  async function submit() {
    if (busy || done) return;
    setBusy(true); setError("");
    operation.current ??= crypto.randomUUID();
    try {
      const base = storeId ? "/api/store/subscription/" : "/api/subscriptions/customer/";
      const response = await fetch(scopeStoreHref(base + encodeURIComponent(reference) + "/" + action, storeId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: operation.current, expectedVersion: version, acknowledged: true }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Membership change was not completed.");
      setDone(true); setConfirm(false); router.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Membership change was not completed."); }
    finally { setBusy(false); }
  }
  if (done) return <p role="status">Renewal {pausing ? "paused" : "resumed"}.</p>;
  if (!pausing && !canResume) return <p>Renewal is paused. If the paid period has ended, cancel this membership and review a new plan.</p>;
  return <div className="mt-3 space-y-2">
    {confirm ? <>
      <p>{pausing ? "Pause all new automatic renewal charges? Paid benefits remain available only through the current paid period." : `Resume automatic card renewals at R${price} per month, beginning at the next scheduled date. No charge is made now.`} Paid through: {new Date(paidThrough).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg", dateStyle: "medium", timeStyle: "short" })} SAST.</p>
      <button type="button" className="border rounded px-3 py-2" onClick={submit} disabled={busy}>Confirm {action}</button>{" "}
      <button type="button" className="underline" onClick={() => setConfirm(false)} disabled={busy}>Back</button>
    </> : <button type="button" className="underline" onClick={() => setConfirm(true)}>{pausing ? "Pause renewal" : "Resume renewal"}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
