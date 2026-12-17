"use client";
import { useState } from "react";
import { Button } from "@/components/ui/Button";

export function StoreRecommendationEditor({ storeId, initialRank, active }: { storeId: string; initialRank: number | null; active: boolean }) {
  const [rank, setRank] = useState(String(initialRank ?? "1"));
  const [current, setCurrent] = useState(initialRank);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  async function save(recommendedRank: number | null) {
    setBusy(true); setMessage(""); setError("");
    try {
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}/featured`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recommendedRank }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Could not update the recommendation.");
      setCurrent(recommendedRank);
      setMessage(recommendedRank === null ? "Recommendation removed." : "Recommendation saved.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update the recommendation."); }
    finally { setBusy(false); }
  }
  return <div className="space-y-3">
    <p className="text-sm">{current === null ? "Not recommended" : `Recommended · placement rank ${current}`}</p>
    <form className="flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); if (active && !busy) void save(Number(rank)); }}>
      <label className="flex flex-col gap-1 text-sm" htmlFor="recommendation-rank">Placement rank (1 is first)
        <input id="recommendation-rank" type="number" min={1} max={10000} step={1} value={rank} onChange={e => setRank(e.target.value)}
          disabled={!active || busy} required className="rounded border p-2" />
      </label>
      <Button type="submit" disabled={!active || busy}>Save recommendation</Button>
      {current !== null && <Button type="button" variant="secondary" disabled={busy} onClick={() => void save(null)}>Remove recommendation</Button>}
    </form>
    {!active && <p className="text-sm">Approve the store account before setting its recommendation.</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" className="text-sm text-[var(--kt-red)]">{error}</p>}
  </div>;
}
