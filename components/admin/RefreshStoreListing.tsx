"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function RefreshStoreListing({ storeId, offerReference, version }: {
  storeId: string; offerReference: string; version: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function refresh() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}/checkout-certification`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "REFRESH_LISTING", offerReference, expectedVersion: version }),
      });
      const data = await response.json();
      if (!response.ok) {
        setMessage(data.error ?? "Refresh failed. Reload the store and try again.");
        return;
      }
      setMessage(data.listed ? "This offer is visible in the public shop."
        : data.visible ? "The store is visible. Review the product’s publication and availability."
        : "Listing refreshed. The store is still hidden. Check the store readiness details above.");
      router.refresh();
    } catch {
      setMessage("Could not confirm the refresh. Reload the store to check the current listing.");
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-1 text-sm">
    <button type="button" className="font-semibold underline" disabled={busy} onClick={refresh}>
      {busy ? "Refreshing…" : "Refresh marketplace listing"}
    </button>
    <p role="status">{message || "Rebuild the public listing from the approved offer. All existing store and checkout checks still apply."}</p>
  </div>;
}
