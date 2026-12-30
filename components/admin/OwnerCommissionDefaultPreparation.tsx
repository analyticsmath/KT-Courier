"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type PreparationResult = Readonly<{ prepared: number; preserved: number; status: "DRAFT"; independentReviewRequired: true }>;

export function OwnerCommissionDefaultPreparation() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function prepare() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/admin/commission-plans/owner-selected-defaults", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      const data = await response.json() as Partial<PreparationResult> & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Commission defaults could not be prepared.");
      setMessage(`Drafts prepared: ${data.prepared ?? 0}. Existing plans unchanged: ${data.preserved ?? 0}.`);
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Commission defaults could not be prepared.");
    } finally {
      setBusy(false);
    }
  }

  return <details className="cp-card cp-defaults" aria-label="owner-approved-commission-defaults">
    <summary>Prepare missing plans in bulk <small>30% courier · 8% store</small></summary>
    <p>Only active stores and services without a plan receive a draft. Existing terms stay unchanged. Each draft still needs review and activation.</p>
    <button type="button" onClick={() => void prepare()} disabled={busy}>
      {busy ? "Preparing drafts…" : "Prepare missing commission drafts"}
    </button>
    {message && <p role="status">{message}</p>}
  </details>;
}
