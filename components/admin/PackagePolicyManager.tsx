"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";

type PolicyRow = {
  id: string; stableKey: string; versionNumber: number; status: string;
  effectiveFrom: string; effectiveTo: string | null; prohibitedClassifications: string[];
  fragileHandlingRequired: boolean; highValueDeclarationRequired: boolean;
  declaredValueMinimum: string | null; declaredValueMaximum: string | null;
  allowedClassifications: {id: string; label: string}[]; insuranceMode: string; insuranceCoverageLimit: string | null; packagingRequirements: string | null;
};
function formatDate(value: string) {
  return new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" }).format(new Date(value)) + " SAST";
}
export function PackagePolicyManager({ rows, canManage }: { rows: PolicyRow[]; canManage: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);

  async function action(path: string, body?: Record<string, unknown>) {
    setBusy(true); setMessage("");
    try {
      const response = await fetch(path, {
        method: "POST", headers: { "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Policy operation failed. Check the values and retry.");
      setMessage(body ? "Draft version saved. Review it before activation." : "Policy version activated at its specified effective date.");
      setConfirm(null);
      router.refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Policy operation failed."); }
    finally { setBusy(false); }
  }
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const key = String(form.get("stableKey") ?? "").trim().toUpperCase();
    const effectiveFrom = String(form.get("effectiveFrom") ?? "");
    const effectiveTo = String(form.get("effectiveTo") ?? "");
    const optionalMoney = (name: string) => String(form.get(name) ?? "").trim() || undefined;
    void action("/api/admin/shipping/package-policies", {
      stableKey: key, versionNumber: Math.max(0, ...rows.filter(r => r.stableKey === key).map(r => r.versionNumber)) + 1,
      effectiveFrom: new Date(effectiveFrom + "T00:00:00+02:00").toISOString(),
      ...(effectiveTo ? { effectiveTo: new Date(effectiveTo + "T00:00:00+02:00").toISOString() } : {}),
      prohibitedClassifications: String(form.get("prohibitedClassifications") ?? "").split("\n").map(s => s.trim()).filter(Boolean),
      fragileHandlingRequired: form.has("fragileHandlingRequired"), highValueDeclarationRequired: form.has("highValueDeclarationRequired"),
      declaredValueMinimum: optionalMoney("declaredValueMinimum"), declaredValueMaximum: optionalMoney("declaredValueMaximum"),
      insuranceMode: String(form.get("insuranceMode")), insuranceCoverageLimit: optionalMoney("insuranceCoverageLimit"),
      packagingRequirements: { instructions: String(form.get("packagingRequirements") ?? "").trim(), allowedClassifications: String(form.get("allowedClassifications") ?? "").split("\n").map(line => line.trim()).filter(Boolean).map(line => { const [id, ...label] = line.split("|"); return { id: id.trim().toUpperCase(), label: label.join("|").trim() }; }) },
    });
  }
  return (
    <div className="space-y-6">
      {canManage && <form onSubmit={submit} className="space-y-4">
        <h2 className="text-lg font-semibold">Create policy draft</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div><Label htmlFor="policy-key">Policy code</Label><Input id="policy-key" name="stableKey" defaultValue="PARCEL_DELIVERY" required pattern="[A-Z][A-Z0-9_]{2,80}" /></div>
          <div><Label htmlFor="policy-start">Effective date (SAST)</Label><Input id="policy-start" type="date" name="effectiveFrom" required /></div>
          <div><Label htmlFor="policy-end">End date (exclusive, optional)</Label><Input id="policy-end" type="date" name="effectiveTo" /></div>
          <div><Label htmlFor="policy-insurance">Insurance handling</Label><select id="policy-insurance" name="insuranceMode" defaultValue="CLIENT_VALUE_REQUIRED" className="w-full rounded border p-2"><option value="CLIENT_VALUE_REQUIRED">Declared value required</option><option value="UNAVAILABLE">Unavailable</option><option value="AVAILABLE">Available under approved terms</option></select></div>
          {[["declaredValueMinimum", "Minimum declared value (R)"], ["declaredValueMaximum", "Maximum declared value (R)"], ["insuranceCoverageLimit", "Insurance coverage limit (R)"]].map(([name,label]) => <div key={name}><Label htmlFor={name}>{label}</Label><Input id={name} name={name} type="number" min="0" step="0.01" /></div>)}
        </div>
        <label className="flex gap-2"><input type="checkbox" name="fragileHandlingRequired" /> Require fragile handling and packaging confirmation</label>
        <label className="flex gap-2"><input type="checkbox" name="highValueDeclarationRequired" /> Require positive declared value for high-value consignments</label>
        <div><Label htmlFor="policy-allowed">Approved contents categories (one CODE | Display label per line)</Label><textarea id="policy-allowed" name="allowedClassifications" rows={5} maxLength={15000} className="w-full rounded border p-2" /><p className="text-sm">Required for parcel delivery. Keep the same code across policy versions for the same category. Other or unclear contents must be reviewed by operations.</p></div>
        <div><Label htmlFor="policy-prohibited">Prohibited classifications (one per line)</Label><textarea id="policy-prohibited" name="prohibitedClassifications" rows={4} maxLength={8100} className="w-full rounded border p-2" /></div>
        <div><Label htmlFor="policy-packaging">Approved packaging instructions</Label><textarea id="policy-packaging" name="packagingRequirements" rows={4} maxLength={3000} className="w-full rounded border p-2" required /></div>
        <Button type="submit" loading={busy}>Save draft</Button>
      </form>}
      {message && <p role="status">{message}</p>}
      {!rows.length && <p>No package policy versions have been configured.</p>}
      <div className="space-y-3">
        {rows.map(row => <article key={row.id} className="space-y-2 rounded border p-4">
          <div className="flex flex-wrap justify-between gap-2"><h3 className="font-semibold">{row.stableKey} · Version {row.versionNumber}</h3><span>{row.status}</span></div>
          <p>Effective {formatDate(row.effectiveFrom)}{row.effectiveTo ? " until " + formatDate(row.effectiveTo) : ""}</p>
          <p>Allowed categories: {row.allowedClassifications.map(c => c.id + " — " + c.label).join(", ") || "Not configured"}</p>
          <p>Restrictions: {row.prohibitedClassifications.join(", ") || "None specified"}</p>
          <p>Declared value: {row.declaredValueMinimum ?? "No minimum"} / {row.declaredValueMaximum ?? "No maximum"} · Insurance: {row.insuranceMode.replaceAll("_"," ").toLowerCase()}{row.insuranceCoverageLimit ? " (up to R" + row.insuranceCoverageLimit + ")" : ""}</p>
          <p>Fragile handling: {row.fragileHandlingRequired ? "Required" : "Not configured"} · High-value declaration: {row.highValueDeclarationRequired ? "Required" : "Not configured"}</p>
          {row.packagingRequirements && <p>Packaging: {row.packagingRequirements}</p>}
          {canManage && row.status === "DRAFT" && (confirm === row.id ?
            <div className="flex flex-wrap gap-2"><p className="w-full">Activate this exact policy version only if the business has approved these rules.</p><Button loading={busy} onClick={() => void action("/api/admin/shipping/package-policies/" + encodeURIComponent(row.stableKey) + "/" + row.versionNumber + "/activate")}>Confirm activation</Button><Button variant="secondary" onClick={() => setConfirm(null)}>Cancel</Button></div> :
            <Button variant="secondary" onClick={() => setConfirm(row.id)} disabled={busy}>Review and activate</Button>)}
        </article>)}
      </div>
    </div>
  );
}
