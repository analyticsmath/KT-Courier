"use client";
import { utcDateInputToIso } from "@/lib/utils/utc-date-input";
import { useRef, useState } from "react";
import { DeliveryVersionActions, useReviewTime } from "./DeliveryVersionActions";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import { PROVINCES } from "@/lib/client-platform/contracts";
import type { DeliveryPolicyVersion } from "@/lib/marketplace-checkout/delivery-policy";
type Version = DeliveryPolicyVersion & { updatedAt: string };
export function MarketplaceDeliveryPolicyManager({ initial, actorId, canManage, isSuperAdmin = false }: { isSuperAdmin?: boolean; initial: Version[]; actorId: string; canManage: boolean }) {
  const [versions, setVersions] = useState(initial);
  const viewedAt = useReviewTime(versions);
  const pending = useRef(false);
  const [ruleCount, setRuleCount] = useState(1);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function request(method: string, body: unknown) {
    if (busy || pending.current) return;
    pending.current = true;
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/admin/marketplace-delivery-policy", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error);
      const current = await fetch("/api/admin/marketplace-delivery-policy"); if (!current.ok) throw new Error("Saved. Reload to read the current version.");
      setVersions(await current.json());
      setMessage(result.status === "ACTIVE"
        ? Date.parse(result.effectiveFrom) > Date.now() ? "Tariffs approved and scheduled." : "Tariffs approved and activated."
        : "Policy version and audit history saved.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Policy could not be saved."); }
    finally { pending.current = false; setBusy(false); }
  }
  function draft(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const rules = Array.from({ length: ruleCount }, (_, index) => {
      const read = (key: string) => String(form.get(`${index}-${key}`) ?? "");
      return { key: read("key"), sizeClass: read("sizeClass"), minDistanceKm: Number(read("minDistanceKm")), maxDistanceKm: Number(read("maxDistanceKm")), province: read("province") || null, regionId: read("regionId") || null, storeId: read("storeId") || null, fee: read("fee"), highRiskSurcharge: read("highRiskSurcharge"), minimumFee: read("minimumFee"), maximumFee: read("maximumFee") || null };
    });
    const activate = isSuperAdmin && (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "SAVE_AND_ACTIVATE";
    const from = String(form.get("effectiveFrom") ?? "");
    try {
      void request("POST", {
        ...(activate ? { action: "SAVE_AND_ACTIVATE" } : {}),
        expectedVersion: Math.max(0, ...versions.map(v => v.version)),
        effectiveFrom: !from && activate ? new Date().toISOString() : utcDateInputToIso(from),
        effectiveTo: form.get("effectiveTo") ? utcDateInputToIso(String(form.get("effectiveTo"))) : null,
        reason: form.get("reason"), rules,
      });
    } catch { setMessage("Enter a UTC start date for a draft and check the end date."); }
  }
  return <div className="space-y-6"><p>{isSuperAdmin ? "Review all fees and distance bands. Activation replaces the full tariff table for the selected period." : "A different administrator must approve a draft before activation."} Distance bands include the start and exclude the end.</p><p role="status" aria-live="polite">{message}</p>
    {canManage ? <form onSubmit={draft} className="space-y-4"><h2>Set delivery tariffs</h2>{Array.from({ length: ruleCount }, (_, index) => <fieldset key={index} className="grid gap-3 rounded border p-4 sm:grid-cols-2"><legend>Tariff row {index + 1}</legend><div><Label htmlFor={`${index}-key`}>Rule key</Label><Input id={`${index}-key`} name={`${index}-key`} pattern="[A-Z0-9_-]{2,60}" required /></div><div><Label htmlFor={`${index}-sizeClass`}>Parcel class</Label><select id={`${index}-sizeClass`} name={`${index}-sizeClass`} className="w-full border p-3"><option value="SMALL">Small</option><option value="MEDIUM">Medium</option><option value="LARGE">Large</option><option value="ANY">Explicitly all parcel sizes</option></select></div>{([['minDistanceKm', 'Distance band start (km)'], ['maxDistanceKm', 'Distance band end (km)'], ['fee', 'Delivery fee (ZAR, two decimals)'], ['highRiskSurcharge', 'High-risk surcharge (ZAR, two decimals)'], ['minimumFee', 'Minimum fee (ZAR, two decimals)'], ['maximumFee', 'Maximum fee (optional)']] as const).map(([key, label]) => <div key={key}><Label htmlFor={`${index}-${key}`}>{label}</Label><Input id={`${index}-${key}`} name={`${index}-${key}`} type={key.includes("Distance") ? "number" : "text"} min="0" step="0.001" required={key !== "maximumFee"} /></div>)}<div><Label htmlFor={`${index}-province`}>Province scope</Label><select id={`${index}-province`} name={`${index}-province`} className="w-full border p-3"><option value="">Use explicit region scope</option>{PROVINCES.map((p) => <option key={p}>{p}</option>)}</select></div>{([['regionId', 'Region ID (optional when province supplied)'], ['storeId', 'Authorized store override ID (optional)']] as const).map(([key, label]) => <div key={key}><Label htmlFor={`${index}-${key}`}>{label}</Label><Input id={`${index}-${key}`} name={`${index}-${key}`} /></div>)}</fieldset>)}
      <Button type="button" variant="secondary" disabled={busy || ruleCount >= 500} onClick={() => setRuleCount((n) => n + 1)}>Add tariff row</Button>
      {ruleCount > 1 && <Button type="button" variant="secondary" disabled={busy} onClick={() => setRuleCount(n => n - 1)}>Remove last row</Button>}
      {isSuperAdmin && <p>Leave the start empty to activate now. A future start schedules the new tariffs. Drafts require a start date.</p>}
      <div><Label htmlFor="matrix-from">Effective from (UTC)</Label><Input id="matrix-from" name="effectiveFrom" type="datetime-local" required={!isSuperAdmin} /></div><div><Label htmlFor="matrix-to">Effective until (UTC, optional)</Label><Input id="matrix-to" name="effectiveTo" type="datetime-local" /></div><div><Label htmlFor="matrix-reason">Audit reason and authority</Label><Input id="matrix-reason" name="reason" minLength={10} maxLength={500} required /></div><div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={busy} variant={isSuperAdmin ? "secondary" : "primary"}>Save draft version</Button>
        {isSuperAdmin && <Button type="submit" value="SAVE_AND_ACTIVATE" disabled={busy}>Save and activate tariffs</Button>}
      </div></form> : null}
    <h2>Version and approval history</h2>{versions.length ? versions.map((version) => <section key={version.version} className="space-y-3 rounded border p-4"><h3>Version {version.version} · {version.status}</h3><p>Effective {version.effectiveFrom} to {version.effectiveTo ?? "open ended"}</p><ul>{version.rules.map((rule) => <li key={rule.key}>{rule.key}: {rule.sizeClass}, {rule.minDistanceKm}–{rule.maxDistanceKm} km, {rule.province ?? rule.regionId}, R{rule.fee}, high-risk +R{rule.highRiskSurcharge}{rule.storeId ? " · store override" : ""}</li>)}</ul>{canManage && version.status !== "RETIRED" ?
      <DeliveryVersionActions key={version.updatedAt} packaging={false} version={version}
        isSuperAdmin={isSuperAdmin} actorId={actorId} busy={busy} viewedAt={viewedAt}
        onDecision={(action, reason) => void request("PATCH", { version: version.version, expectedUpdatedAt: version.updatedAt, action, reason })} />
     : null}</section>) : <p>No separate matrix exists. When the matrix model is selected, checkout requires an applicable approved matrix.</p>}
  </div>;
}
