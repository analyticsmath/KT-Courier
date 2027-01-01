"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

import { Input } from "@/components/ui/Input";
import { packageFitsLimits, type PackageMeasurements } from "@/lib/catalog/package-fit";
import type { StoreOfferDiagnosticsReport } from "@/lib/admin/store-offer-diagnostics.service";

type Props = {
  storeId: string; offerReference: string; offerVersion: number; revision?: string;
  correction?: { revision: string; measurements: PackageMeasurements };
  limits?: StoreOfferDiagnosticsReport["packageLimits"];
};

export function VendorPackageDecision({ storeId, offerReference, offerVersion, revision, limits, correction }: Props) {
  const router = useRouter();
  const id = useId();
  const pending = useRef(false);
  const [state, setState] = useState<"ready" | "busy" | "saved" | "stale">("ready");
  const [issue, setIssue] = useState("");
  async function sign(measurements?: PackageMeasurements) {
    if (pending.current || state !== "ready") return;
    if (measurements && correction && (Object.keys(measurements) as (keyof PackageMeasurements)[])
        .every(key => measurements[key] === correction.measurements[key])) {
      setIssue("Change a measurement before saving a correction.");
      return;
    }
    if (measurements && limits?.length && !packageFitsLimits(measurements, [...limits])) {
      setIssue("The packed size or weight exceeds the courier limits below. Check the units or repack this item.");
      return;
    }
    pending.current = true;
    setIssue("");
    setState("busy");
    try {
      const response = await fetch("/api/admin/catalog-packaging-declarations", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25_000),
        body: JSON.stringify(revision
          ? { action: "APPROVE_VENDOR_PACKAGE", storeId, offerReference, offerVersion, revision }
          : correction
          ? { action: "CORRECT_AND_ACTIVATE", storeId, offerReference, offerVersion, revision: correction.revision, measurements }
          : { action: "MEASURE_AND_ACTIVATE", storeId, offerReference, offerVersion, measurements }),
      });
      const result = await response.json();
      if (!response.ok) {
        setIssue(result.error || "Could not approve the package. Check the latest measurements.");
        setState(response.status === 409 ? "stale" : "ready");
        return;
      }
      if (result.status !== "ACTIVE" || result.offerReference !== offerReference) throw Error();
      setState("saved");
      router.refresh();
    } catch {
      setState("stale");
      setIssue("Approval could not be confirmed. Refresh the store before retrying.");
    } finally {
      pending.current = false;
    }
  }
  return <div className="space-y-2">
    {revision && <p>Check these measurements before using them to price delivery for one packed unit.</p>}
    {issue && <p role="alert">{issue}</p>}
    {state === "saved" ? <p role="status">Packaging active. Check the remaining store requirements.</p>
      : state === "stale" ? <Button type="button" variant="secondary" onClick={() => window.location.reload()}>Refresh store</Button>
      : revision ? <Button type="button" disabled={state === "busy"} onClick={() => void sign()}>
        {state === "busy" ? "Approving…" : "Approve and activate package"}
      </Button>
      : <form className="space-y-3" onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          void sign({ lengthCm: Number(data.get("lengthCm")), widthCm: Number(data.get("widthCm")),
            heightCm: Number(data.get("heightCm")), weightKg: Number(data.get("weightKg")) });
        }}>
        <fieldset disabled={state === "busy"}>
          <legend>Measure one packed unit, including the box and padding. Saving activates these measurements for delivery pricing.</legend>
          <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {([["lengthCm", "Length (cm)"], ["widthCm", "Width (cm)"], ["heightCm", "Height (cm)"], ["weightKg", "Weight (kg)"]] as const)
              .map(([name, label]) => <div key={name}>
                <label className="mb-1 block font-medium" htmlFor={id + name}>{label}</label>
                <Input id={id + name} name={name} defaultValue={correction?.measurements[name]} type="number" inputMode="decimal" required min="0.0001"
                  step="0.0001" max={name === "weightKg" ? 10000 : 1000} />
              </div>)}
          </div>
        </fieldset>
        {limits?.length ? <p className="text-xs text-[var(--kt-text-soft)]">Courier limits per parcel · {limits.map(p =>
          p.lengthCm + " × " + p.widthCm + " × " + p.heightCm + " cm / " + p.maximumWeightKg + " kg").join(" · ")}</p> : null}
        <Button type="submit" disabled={state === "busy"}>{state === "busy" ? "Activating…" : correction ? "Save and activate correction" : "Save and activate"}</Button>
      </form>}
  </div>;
}
