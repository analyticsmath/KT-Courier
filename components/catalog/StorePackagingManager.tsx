"use client";

import { currentStoreScopedHref } from "@/lib/client-platform/store-context-links";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { CatalogPackagingFields, EMPTY_PACKAGING, packagingInput, type PackageLimit, type PackagingFields } from "./CatalogPackagingFields";
import type { PackagingDeclaration } from "@/lib/services/catalog-packaging.service";
import { CatalogPackagingSchema } from "@/lib/validation/catalog-packaging";
import { packageFitsLimits } from "@/lib/catalog/package-fit";

type SavedUnit = Omit<PackagingDeclaration, "actorUserId" | "storeId">;
type Props = {
  offers: { publicReference: string; storeSku: string; published?: boolean }[];
  approvedRevisions?: string[];
  initial?: SavedUnit[];
  limits?: PackageLimit[];
  preferredOffer?: string;
};

function fields(unit?: SavedUnit): PackagingFields {
  return unit ? {
    lengthCm: String(unit.lengthCm), widthCm: String(unit.widthCm), heightCm: String(unit.heightCm),
    weightKg: String(unit.weightKg), description: unit.description,
  } : EMPTY_PACKAGING;
}

export function StorePackagingManager({ offers, initial = [], limits = [], approvedRevisions = [], preferredOffer }: Props) {
  const router = useRouter();
  const pending = useRef(false);
  const [offer, setOffer] = useState(() => preferredOffer
    ? offers.find(item => item.publicReference === preferredOffer)?.publicReference ?? ""
    : (offers.find(item => !initial.some(d => d.offerReference === item.publicReference)) ?? offers[0])?.publicReference ?? "");
  const [saved, setSaved] = useState(initial);
  const [drafts, setDrafts] = useState<Record<string, PackagingFields>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [issue, setIssue] = useState("");
  const [stale, setStale] = useState(false);
  const unit = saved.find(row => row.offerReference === offer);
  const approved = unit && approvedRevisions.includes(unit.revision);
  const published = offers.find(item => item.publicReference === offer)?.published;
  const value = drafts[offer] ?? fields(unit);
  const parsed = CatalogPackagingSchema.safeParse(packagingInput(value));
  const unchanged = unit && parsed.success && unit.lengthCm === parsed.data.lengthCm &&
    unit.widthCm === parsed.data.widthCm && unit.heightCm === parsed.data.heightCm &&
    unit.weightKg === parsed.data.weightKg && unit.description === parsed.data.description;
  const missing = offers.filter(item => !saved.some(row => row.offerReference === item.publicReference));
  function select(reference: string) {
    setOffer(reference);
    setMessage("");
    setIssue("");
    setStale(false);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current || unchanged || !offer || stale) return;
    setMessage("");
    if (!parsed.success) {
      setIssue(parsed.error.issues[0]?.path[0] === "description"
        ? "Describe the packaging in 10 to 500 characters."
        : "Enter positive dimensions in centimetres and weight in kilograms, with up to four decimal places.");
      return;
    }
    if (limits.length && !packageFitsLimits(parsed.data, limits)) {
      setIssue("The package exceeds the courier limits. Check the units or repack this item.");
      return;
    }
    pending.current = true;
    setBusy(true);
    setIssue("");
    try {
      const response = await fetch(currentStoreScopedHref("/api/store/catalog/packaging"), {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25000),
        body: JSON.stringify({ offerReference: offer, packaging: parsed.data, expectedRevision: unit?.revision ?? null }),
      });
      const body = await response.json();
      if (!response.ok) {
        if (response.status === 409) setStale(true);
        setIssue(body.error || "Package could not be submitted. Check the measurements and try again.");
        return;
      }
      const declaration = body.declaration;
      if (!declaration?.revision || declaration.offerReference !== offer) throw Error();
      setSaved(current => [...current.filter(row => row.offerReference !== offer), declaration]);
      setDrafts(current => ({ ...current, [offer]: fields(declaration) }));
      setMessage("Measurements saved for " + offers.find(item => item.publicReference === offer)?.storeSku + ".");
      router.refresh();
    } catch {
      setIssue("We couldn’t confirm the save. Reload to check the latest measurements.");
      setStale(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <form onSubmit={save} className="space-y-4">
    <div className="flex flex-wrap justify-between gap-2">
      <label htmlFor="packaging-offer" className="font-medium">Product offer</label>
      <span className="text-sm">{offers.length - missing.length} of {offers.length} measured</span>
    </div>
    <select disabled={busy} id="packaging-offer" className="w-full rounded border p-3" value={offer}
      onChange={event => select(event.target.value)}>
      {!offer && <option value="">This offer is unavailable. Choose a current offer.</option>}
      {offers.map(item => <option key={item.publicReference} value={item.publicReference}>
        {item.storeSku} · {missing.includes(item) ? "Needs measurements" :
          saved.some(row => row.offerReference === item.publicReference && approvedRevisions.includes(row.revision)) ? "Approved" :
          item.published === false ? "Saved" : "Awaiting review"}
      </option>)}
    </select>
    {offer && <>
      {unit ? <div className="space-y-1 text-sm">
        <p className="font-medium">{approved ? "Measurements approved for one packed unit."
          : published === false ? "Measurements saved. Packaging review follows publication of this offer."
          : "Awaiting packaging review by KT Couriers."}</p>
        <p>{unit.source === "SUPER_ADMIN" && "KT Couriers recorded these measurements. "}
          {approved ? "Only change these details if the package changes. Submitting a change pauses this listing until review and may require a new store checkout check."
            : "You only need to resubmit if the package changes."}</p>
      </div> : <p className="text-sm">Measure one packed unit, including the box and padding. Submit it here for review.</p>}
      <fieldset disabled={busy || stale}><CatalogPackagingFields limits={limits} value={value} onChange={next => {
        setDrafts(current => ({ ...current, [offer]: next }));
        setIssue("");
        setMessage("");
      }} /></fieldset>
      {issue && <p role="alert">{issue}</p>}
      <p role="status">{message}</p>
      <div className="flex flex-wrap gap-3">
        {stale ? <Button type="button" onClick={() => window.location.reload()}>Reload product</Button>
          : <Button type="submit" disabled={busy || Boolean(unchanged)}>
            {busy ? "Submitting package…" : unchanged ? "Measurements saved" : "Submit package for review"}
          </Button>}
        {unit && missing.length > 0 && <Button type="button" disabled={busy} variant="secondary"
          onClick={() => select(missing[0].publicReference)}>Measure {missing[0].storeSku}</Button>}
      </div>
    </>}
  </form>;
}
