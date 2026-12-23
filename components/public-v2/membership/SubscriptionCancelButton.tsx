"use client";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { useState } from "react";
import { useRouter } from "next/navigation";
export function SubscriptionCancelButton({ reference, storeId }: { reference: string; storeId?: string }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  async function cancel() {
    setBusy(true); setError("");
    try {
      const path = storeId ? "/api/store/subscription/" : "/api/subscriptions/customer/";
      const r = await fetch(scopeStoreHref(path + encodeURIComponent(reference) + "/cancel", storeId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: crypto.randomUUID() }) });
      if (!r.ok) throw Error("Cancellation could not be scheduled. Please contact support if the problem persists.");
      setConfirm(false); router.refresh();
    } catch(e) { setError(e instanceof Error ? e.message : "Cancellation was not scheduled."); } finally { setBusy(false); }
  }
  return <div className="mt-3 space-y-2">{confirm ? <><p>Cancel at the end of the current paid period? No new renewal will be requested after cancellation is scheduled.</p><button type="button" onClick={cancel} disabled={busy} className="border rounded px-3 py-2">Confirm cancellation</button> <button type="button" onClick={() => setConfirm(false)} disabled={busy} className="underline">Keep membership</button></> : <button type="button" className="underline" onClick={() => setConfirm(true)}>Cancel renewal</button>}{error && <p role="alert">{error}</p>}</div>;
}
