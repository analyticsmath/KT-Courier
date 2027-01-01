"use client";
import { utcDateInputToIso } from "@/lib/utils/utc-date-input";
import { useRef, useState } from "react";
import { DeliveryVersionActions, useReviewTime } from "./DeliveryVersionActions";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import { matchesReviewedUnit, introducesSyntheticPackage, packagingPeriodEnded, pickEffectiveActivePackageVersion } from "@/lib/marketplace-checkout/effective-packaging";
import type { TrustedPackageVersion } from "@/lib/marketplace-checkout/parcel-classification";

import type { PackageReviewRow } from "@/lib/admin/package-review-queue";
import Link from "next/link";
import { MeasuredConsignmentDraft } from "./MeasuredConsignmentDraft";

type Version = TrustedPackageVersion & { updatedAt: string };
export function MarketplaceTrustedPackageManager({ initial, actorId, canManage, isSuperAdmin = false }: { isSuperAdmin?: boolean; initial: Version[]; actorId: string; canManage: boolean }) {
  const [declarations, setDeclarations] = useState<PackageReviewRow[]>([]);
  const [declarationCursor, setDeclarationCursor] = useState<string | null>(null);
  const [versions, setVersions] = useState(initial);
  const viewedAt = useReviewTime(versions);
  const active = viewedAt === null ? null : pickEffectiveActivePackageVersion(versions, new Date(viewedAt));
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState("");
  const saving = useRef(false);
  async function request(method: string, body: unknown, activate = false) {
    if (saving.current || busy) return;
    saving.current = true;
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/admin/marketplace-trusted-packages", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error ?? "Packaging could not be saved.");
      if (activate && result.status !== "ACTIVE") throw new Error("Activation could not be confirmed. Refresh packaging.");
      const current = await fetch("/api/admin/marketplace-trusted-packages", { cache: "no-store" }); if (!current.ok) throw new Error("Saved. Reload the page to read current packaging.");
      setVersions(await current.json());
      setMessage(activate ? "Measurements approved and activated for delivery pricing." : "Trusted package version and audit history saved.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Packaging could not be saved."); }
    finally { saving.current = false; setBusy(false); }
  }
  async function loadDeclarations(cursor?: string) {
    setBusy(true);
    try {
      const url = cursor ? `/api/admin/catalog-packaging-declarations?cursor=${encodeURIComponent(cursor)}` : "/api/admin/catalog-packaging-declarations";
      const response = await fetch(url);
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Could not load vendor packages.");
      const received = body.declarations as PackageReviewRow[];
      setDeclarations(current => cursor
        ? [...current.filter(item => !received.some(next => next.offerReference === item.offerReference)), ...received]
        : received);
      setDeclarationCursor(body.nextCursor ?? null);
      setMessage(!cursor && !received.length && !body.nextCursor ? "No package submissions yet." : "");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load vendor packages."); }
    finally { setBusy(false); }
  }
  async function prepareDeclaration(declaration: PackageReviewRow) {
    if (busy || declaration.offer.state !== "READY") return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/admin/catalog-packaging-declarations", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25000),
        body: JSON.stringify(isSuperAdmin ? {
          action: "APPROVE_VENDOR_PACKAGE", storeId: declaration.storeId, offerReference: declaration.offerReference,
          offerVersion: declaration.offer.version, revision: declaration.revision,
        } : { offerReference: declaration.offerReference, revision: declaration.revision,
          expectedVersion: Math.max(0, ...versions.map(version => version.version)),
          reason: "Prepare submitted package measurements for review." }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Could not review this package.");
      if (isSuperAdmin && (body.status !== "ACTIVE" || body.offerReference !== declaration.offerReference))
        throw new Error("Activation could not be confirmed. Reload the submissions.");
      const current = await fetch("/api/admin/marketplace-trusted-packages", { cache: "no-store" });
      if (!current.ok) throw new Error("Saved. Reload the page to see the current review.");
      setVersions(await current.json());
      setMessage(isSuperAdmin ? "Package activated for " + declaration.offer.sku + "." :
        "Packaging draft saved. Ask another authorised administrator to review it.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Reload the submissions to check the current package.");
    } finally { setBusy(false); }
  }
  function activateMeasured(entry: unknown, reason: string) {
    void request("POST", { action: "SAVE_AND_ACTIVATE", expectedActiveVersion: active?.version ?? 0, entry, reason }, true);
  }
  function draft(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget); const text = (key: string) => String(data.get(key) ?? "");
    try {
      const entry = { storeId: text("storeId"), offerReference: text("offerReference"), variantReference: text("variantReference"), publicationVersion: text("publicationVersion"), modifiers: JSON.parse(text("modifiers")), packingRule: "SINGLE_PREPACKAGED_UNIT", lengthCm: Number(text("lengthCm")), widthCm: Number(text("widthCm")), heightCm: Number(text("heightCm")), weightKg: Number(text("weightKg")), authorityReference: text("authorityReference") };
      if (isSuperAdmin && (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "SAVE_AND_ACTIVATE") {
        if (text("effectiveFrom") || text("effectiveTo")) {
          setMessage("Clear both dates to activate now, or save a dated draft.");
          return;
        }
        activateMeasured(entry, text("reason"));
        return;
      }
      const latest = [...versions].sort((a, b) => b.version - a.version)[0];
      const current = pickEffectiveActivePackageVersion(versions, new Date());
      const packages = (current?.packages ?? []).filter((prior) => !(prior.storeId === entry.storeId && prior.offerReference === entry.offerReference && prior.variantReference === entry.variantReference && prior.publicationVersion === entry.publicationVersion && JSON.stringify(prior.modifiers) === JSON.stringify(entry.modifiers)));
      void request("POST", { expectedVersion: latest?.version ?? 0, effectiveFrom: utcDateInputToIso(text("effectiveFrom")), effectiveTo: text("effectiveTo") ? utcDateInputToIso(text("effectiveTo")) : null, packages: [...packages, entry], bundles: current?.bundles ?? [], reason: text("reason") });
    } catch { setMessage("Enter valid effective dates and a JSON array of modifier selections."); }
  }
  function saveBundle(bundle: NonNullable<TrustedPackageVersion["bundles"]>[number], schedule: {effectiveFrom: string; effectiveTo: string | null; reason: string}) {
    const latest = [...versions].sort((a,b) => b.version - a.version)[0];
    const current = pickEffectiveActivePackageVersion(versions, new Date());
    const fingerprint = (lines: typeof bundle.lines) => JSON.stringify(lines.map(line => ({
      offerReference:line.offerReference, variantReference:line.variantReference,
      publicationVersion:line.publicationVersion, quantity:line.quantity,
      modifiers:[...line.modifiers].sort((a,b)=>a.optionReference.localeCompare(b.optionReference)),
    })).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
    const bundles = (current?.bundles ?? []).filter(prior => prior.storeId !== bundle.storeId || fingerprint(prior.lines) !== fingerprint(bundle.lines));
    void request("POST", { expectedVersion:latest?.version ?? 0, ...schedule, packages:current?.packages ?? [], bundles:[...bundles,bundle] });
  }
  return <div className="space-y-4"><p>Check the store, SKU and packed measurements before approval. Use manual entry only for measurements missing from the submission.</p><p role="status" aria-live="polite">{message}</p>
    <section className="space-y-3">
      <h3>Vendor package submissions</h3>
      <Button type="button" disabled={busy} onClick={() => loadDeclarations()}>Load vendor package submissions</Button>
      {declarations.map(declaration => {
        const offer = declaration.offer;
        const approved = matchesReviewedUnit(active, declaration, offer.version, offer.variantReference);
        return <article key={declaration.offerReference} className="space-y-2 rounded border p-3">
          <h4 className="font-semibold">{offer.storeName} · {offer.sku}</h4>
          <p>{declaration.lengthCm} × {declaration.widthCm} × {declaration.heightCm} cm · {declaration.weightKg} kg</p>
          <p className="break-words">{declaration.description}</p>
          <p className="break-all text-sm">{declaration.source === "SUPER_ADMIN" ? "Measured by KT Couriers" : "Submitted by seller"} · {declaration.submittedAt} · {declaration.offerReference}</p>
          {offer.state === "PUBLISH_FIRST" ? <p>Publish this offer before reviewing delivery packaging.</p>
            : offer.state === "CUSTOM" ? <p>Use manual measurements for required options or a sealed consignment for the minimum order.</p>
            : offer.state === "PICKUP" ? <p>Pickup only. No delivery review needed.</p>
            : offer.state === "QA" ? <p>Review this test offer in QA acceptance.</p>
            : approved ? <p className="font-medium">Measurements approved for one packed unit.</p>
            : canManage ? <Button type="button" disabled={busy || viewedAt === null} onClick={() => prepareDeclaration(declaration)}>
              {isSuperAdmin ? "Approve and activate package" : "Prepare packaging review"}
            </Button> : <p>Awaiting review</p>}
          <p><Link className="underline" href={"/admin/stores/" + encodeURIComponent(declaration.storeId) + "#offer-diagnostics"}>Review store and products</Link></p>
        </article>;
      })}
      {declarationCursor ? <Button type="button" disabled={busy} onClick={() => loadDeclarations(declarationCursor)}>Load more vendor submissions</Button> : null}
    </section>
    {canManage ? <details className="space-y-3"><summary className="cursor-pointer font-semibold">Enter package measurements manually</summary><form onSubmit={draft} className="grid gap-3 sm:grid-cols-2"><h3 className="sm:col-span-2">Record one measured package</h3>
      {([['storeId', 'Packaging store ID'], ['offerReference', 'Packaging offer reference'], ['variantReference', 'Packaging variant reference'], ['publicationVersion', 'Packaging publication version'], ['authorityReference', 'Measurement authority reference'], ['reason', 'Packaging audit reason']] as const).map(([key, label]) => <div key={key}><Label htmlFor={`package-${key}`}>{label}</Label><Input id={`package-${key}`} name={key} required minLength={key === "reason" || key === "authorityReference" ? 10 : 1} /></div>)}
      {([['lengthCm', 'Packaged length (cm)'], ['widthCm', 'Packaged width (cm)'], ['heightCm', 'Packaged height (cm)'], ['weightKg', 'Packaged weight (kg)']] as const).map(([key, label]) => <div key={key}><Label htmlFor={`package-${key}`}>{label}</Label><Input id={`package-${key}`} name={key} type="number" min="0.0001" max={key === "weightKg" ? "10000" : "1000"} step="0.0001" required /></div>)}
      <div><Label htmlFor="package-modifiers">Exact modifier selections (JSON)</Label><Input id="package-modifiers" name="modifiers" defaultValue="[]" required /><p className="text-sm">Use an empty array for no modifiers, or optionReference and quantity for each selected option.</p></div>
      <div><Label htmlFor="package-from">Packaging effective from (UTC)</Label><Input id="package-from" name="effectiveFrom" type="datetime-local" required={!isSuperAdmin} /></div><div><Label htmlFor="package-to">Packaging effective until (UTC, optional)</Label><Input id="package-to" name="effectiveTo" type="datetime-local" /></div>
      {isSuperAdmin && <p className="sm:col-span-2">Leave dates empty to activate now and keep the current end date. Enter a start date for a scheduled draft.</p>}
      <div className="flex flex-wrap gap-3 sm:col-span-2">
        <Button type="submit" variant={isSuperAdmin ? "secondary" : "primary"} disabled={busy}>Save packaging draft</Button>
        {isSuperAdmin && <Button type="submit" disabled={busy || viewedAt === null} value="SAVE_AND_ACTIVATE">Save and activate package</Button>}
      </div>
    </form></details> : null}
    {canManage ? <MeasuredConsignmentDraft disabled={busy} onSave={saveBundle} onActivate={isSuperAdmin ? activateMeasured : undefined} /> : null}
    {versions.length ? versions.map((version) => {
      const ended = viewedAt !== null && packagingPeriodEnded(version.effectiveTo, viewedAt);
      return <section id={`packaging-v${version.version}`} className="space-y-3 rounded border p-4" key={version.version}><h3>Packaging version {version.version} · {version.status === "ACTIVE" && viewedAt !== null
        ? active?.version === version.version ? "In use" : ended ? "Expired" : Date.parse(version.effectiveFrom) > viewedAt ? "Scheduled" : "Previous version"
        : version.status}</h3><p>{version.packages.length} single packages · {(version.bundles ?? []).length} reviewed consignments · {version.effectiveFrom} to {version.effectiveTo ?? "open ended"}</p>
      <ul className="space-y-2 text-sm">{version.packages.map(entry => <li key={`${entry.storeId}:${entry.offerReference}:${entry.variantReference}:${JSON.stringify(entry.modifiers)}`} className="break-words"><p>Store {entry.storeId} · {entry.offerReference} · {entry.variantReference} · offer revision {entry.publicationVersion}</p><p>{entry.lengthCm} × {entry.widthCm} × {entry.heightCm} cm · {entry.weightKg} kg</p><p>Evidence: {entry.authorityReference}</p></li>)}</ul>
      {(version.bundles ?? []).map((bundle, index) => <article className="space-y-1 rounded-lg border p-3 text-sm" key={`${bundle.storeId}:${index}`}><h4 className="font-medium">Sealed consignment · store {bundle.storeId}</h4><p>{bundle.lines.length} offer lines · {bundle.lengthCm} × {bundle.widthCm} × {bundle.heightCm} cm · {bundle.weightKg} kg</p><p>Evidence: {bundle.authorityReference}</p><ul>{bundle.lines.map((line, i) => <li className="break-words" key={`${line.offerReference}:${i}`}>{line.quantity} × {line.offerReference} · {line.variantReference} · revision {line.publicationVersion}</li>)}</ul></article>)}
      {!canManage && version.status !== "RETIRED" ? (
        <p className="text-sm">Read-only access. Reviewing packaging requires Manage commercial configuration permission.</p>
      ) : null}
      {version.status !== "RETIRED" && ended ? (
        <p className="text-sm font-medium">This period has ended. Check the current seller measurements and prepare a new version for review.</p>
      ) : null}
      {canManage && version.status !== "RETIRED" ? (
        <DeliveryVersionActions key={version.updatedAt} packaging version={version}
          isSuperAdmin={isSuperAdmin && !introducesSyntheticPackage(version, active)} actorId={actorId} busy={busy} viewedAt={viewedAt}
          onDecision={(action, reason) => void request("PATCH", { version: version.version, expectedUpdatedAt: version.updatedAt, action, reason })} />
      ) : null}</section>}) : <p>No trusted packaging exists. Size-specific tariffs remain unavailable.</p>}
  </div>;
}
