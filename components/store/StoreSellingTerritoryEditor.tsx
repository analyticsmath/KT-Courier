"use client";

import { currentStoreScopedHref } from "@/lib/client-platform/store-context-links";
import { useState } from "react";
import { PROVINCES } from "@/lib/client-platform/contracts";
import type { readStoreTerritory } from "@/lib/services/store-selling-territory.service";
type Territory = Awaited<ReturnType<typeof readStoreTerritory>>;
export function StoreSellingTerritoryEditor({ initial, storeId }: { initial: Territory; storeId: string }) {
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const toggle = (key: "provinces" | "zoneIds", id: string, checked: boolean) => setState(s => ({ ...s, [key]: checked ? [...s[key], id] : s[key].filter(x => x !== id) }));
  async function save() {
    setBusy(true); setMessage("");
    try {
      const response = await fetch(currentStoreScopedHref(`/api/store/profile/selling-territory?storeId=${encodeURIComponent(storeId)}`), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: state.scope, provinces: state.scope === "PROVINCES" ? state.provinces : [], zoneIds: state.scope === "ZONES" ? state.zoneIds : [], expectedUpdatedAt: state.expectedUpdatedAt }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Selling territory could not be saved.");
      setState(s => ({ ...s, ...data })); setMessage("Selling territory saved.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "The request failed. Try again."); }
    finally { setBusy(false); }
  }
  return <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void save(); }}>
    <p>Products remain discoverable nationwide. These optional restrictions limit new purchases to selected areas; active courier coverage is checked independently.</p>
    <fieldset disabled={busy} className="grid gap-3">
      <legend className="font-semibold">Where you accept orders</legend>
      {(["NATIONWIDE", "PROVINCES", "ZONES"] as const).map(scope => <label key={scope} className="flex items-center gap-2"><input type="radio" name="territory" checked={state.scope === scope} onChange={() => setState(s => ({ ...s, scope, provinces: [], zoneIds: [] }))}/>{scope === "NATIONWIDE" ? "Nationwide (subject to KT coverage)" : scope === "PROVINCES" ? "Selected provinces" : "Selected delivery regions"}</label>)}
      {state.scope === "PROVINCES" && <div className="grid gap-2 sm:grid-cols-2">{PROVINCES.map(p => <label key={p} className="flex gap-2"><input type="checkbox" checked={state.provinces.includes(p)} onChange={e => toggle("provinces", p, e.target.checked)}/>{p}</label>)}</div>}
      {state.scope === "ZONES" && <div className="grid gap-2">{state.zones.map(z => <label key={z.id} className="flex gap-2"><input type="checkbox" checked={state.zoneIds.includes(z.id)} onChange={e => toggle("zoneIds", z.id, e.target.checked)}/>{z.name}{z.province ? ` · ${z.province}` : ""}</label>)}{!state.zones.length && <p>There are no active delivery regions. Contact KT Couriers.</p>}</div>}
      <p>Preview: {state.scope === "NATIONWIDE" ? "All areas (within supported fulfilment)" : state.scope === "PROVINCES" ? state.provinces.join(", ") || "No provinces selected" : state.zones.filter(z => state.zoneIds.includes(z.id)).map(z => z.name).join(", ") || "No regions selected"}</p>
      <button type="submit" className="rounded-lg bg-[var(--kt-brand-navy)] px-4 py-2 text-white disabled:opacity-50" disabled={busy}>{busy ? "Saving…" : "Save selling territory"}</button>
    </fieldset>
    <p role="status">{message}</p>
  </form>;
}
