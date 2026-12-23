"use client";
import { useEffect, useState } from "react";
import { ParcelHandlingDeclarationSchema, type ParcelHandlingPolicy } from "@/lib/commercial/parcel-handling-contract";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

export function useParcelHandling() {
  const [policy, setPolicy] = useState<ParcelHandlingPolicy | null | undefined>();
  const [syntheticFixture, setSyntheticFixture] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [classification, setClassification] = useState("");
  const [declaredValue, setDeclaredValue] = useState("");
  const [fragile, setFragile] = useState(false);
  const [highValue, setHighValue] = useState(false);
  const [packagingConfirmed, setPackagingConfirmed] = useState(false);
  const [insuranceRequested, setInsuranceRequested] = useState(false);
  useEffect(() => {
    let live = true;
    fetch("/api/public/parcel-handling-policy", { cache: "no-store" })
      .then(async r => {
        if (!r.ok) throw new Error("Package handling rules are unavailable.");
        const body = await r.json() as { policy: ParcelHandlingPolicy | null; syntheticFixture?: true };
        if (live) { setPolicy(body.policy); setSyntheticFixture(body.syntheticFixture === true); setClassification(""); setError(""); setPackagingConfirmed(false); }
      }).catch(() => { if (live) setError("Package handling rules could not be loaded."); });
    return () => { live = false; };
  }, [revision]);
  const parsed = policy ? ParcelHandlingDeclarationSchema.safeParse({
    policyVersion: policy.versionNumber, classification, fragile, highValue,
    declaredValue: declaredValue || undefined, packagingConfirmed, insuranceRequested,
  }) : null;
  const requiresValue = !!policy && ((highValue && policy.highValueDeclarationRequired) || (insuranceRequested && policy.insuranceMode === "CLIENT_VALUE_REQUIRED"));
  const ready = !error && ((policy === null && syntheticFixture) || (!!policy?.allowedClassifications.some(c => c.id === classification) && !!parsed?.success && (!requiresValue || Number(declaredValue) > 0)));
  return { policy, syntheticFixture, error, ready, declaration: parsed?.success ? parsed.data : undefined,
    classification, setClassification, declaredValue, setDeclaredValue, fragile, setFragile, highValue, setHighValue,
    packagingConfirmed, setPackagingConfirmed, insuranceRequested, setInsuranceRequested, requiresValue,
    retry: () => { setPolicy(undefined); setError(""); setRevision(n => n + 1); },
  };
}
export function ParcelHandlingFields({ handling }: { handling: ReturnType<typeof useParcelHandling> }) {
  const { policy } = handling;
  if (handling.error) return <div className="space-y-2 sm:col-span-2"><p role="alert">{handling.error}</p><Button type="button" variant="secondary" onClick={handling.retry}>Retry handling rules</Button></div>;
  if (policy === undefined) return <p className="sm:col-span-2" role="status">Checking package handling rules…</p>;
  if (policy === null && handling.syntheticFixture) return null;
  if (!policy || !policy.allowedClassifications.length) return <div className="space-y-2 sm:col-span-2"><p role="alert">Parcel booking is not available until operations has published the approved package handling rules and contents categories. You can still request a quote.</p><Button type="button" variant="secondary" onClick={handling.retry}>Check again</Button></div>;
  return <fieldset className="space-y-3 rounded border p-4 sm:col-span-2">
    <legend className="px-1 font-semibold">Package contents and handling</legend>
    {policy.packagingInstructions && <p className="text-sm">{policy.packagingInstructions}</p>}
    {policy.prohibitedClassifications.length > 0 && <p className="text-sm">Not accepted: {policy.prohibitedClassifications.join(", ")}.</p>}
    <label className="block text-sm">Contents classification <select className="w-full rounded border p-2" value={handling.classification} onChange={e => handling.setClassification(e.target.value)} required><option value="">Select approved category</option>{policy.allowedClassifications.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}<option value="UNCERTAIN">Other / not sure — operations review required</option></select></label>
    {handling.classification === "UNCERTAIN" && <p role="alert">Contact operations to review the contents before making a booking. Do not select an unrelated category.</p>}
    <label className="flex gap-2"><input type="checkbox" checked={handling.fragile} onChange={e => handling.setFragile(e.target.checked)} /> Fragile contents</label>
    <label className="flex gap-2"><input type="checkbox" checked={handling.highValue} onChange={e => handling.setHighValue(e.target.checked)} /> High-value contents</label>
    <label className="block text-sm">Declared replacement value (R)<Input type="number" min={policy.declaredValueMinimum ?? "0"} max={policy.declaredValueMaximum ?? undefined} step="0.01" required={handling.requiresValue || policy.declaredValueMinimum !== null} value={handling.declaredValue} onChange={e => handling.setDeclaredValue(e.target.value)} /></label>
    {policy.insuranceMode !== "UNAVAILABLE" && <label className="flex gap-2"><input type="checkbox" checked={handling.insuranceRequested} onChange={e => handling.setInsuranceRequested(e.target.checked)} /> Request insurance review (not confirmation of coverage)</label>}
    {policy.insuranceMode === "UNAVAILABLE" && <p className="text-sm">Insurance is unavailable for this policy.</p>}
    <label className="flex gap-2"><input type="checkbox" checked={handling.packagingConfirmed} onChange={e => handling.setPackagingConfirmed(e.target.checked)} required /> I confirm the content is permitted and the parcel is securely packaged according to these rules.</label>
  </fieldset>;
}
