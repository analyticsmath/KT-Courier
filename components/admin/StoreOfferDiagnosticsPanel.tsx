import { RemoveDeliveryPackage } from "./RemoveDeliveryPackage";
import { VendorPackageDecision } from "./VendorPackageDecision";
import Link from "next/link";
import { RefreshStoreListing } from "./RefreshStoreListing";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import type { StoreOfferDiagnosticsReport } from "@/lib/admin/store-offer-diagnostics.service";

export function StoreOfferDiagnosticsPanel({
  report, canRefresh = false, canSignPackages = false,
}: {
  canRefresh?: boolean;
  canSignPackages?: boolean;
  report: StoreOfferDiagnosticsReport;
}) {
  const pending = report.offers.filter(offer => !offer.packaging.trustedPackageMatched &&
    offer.offerStatus === "ACTIVE" && offer.publicationStatus === "PUBLISHED" &&
    offer.fulfilmentMode !== "STORE_PICKUP" && !offer.packaging.requiresCustomPacking &&
    offer.listingState !== "REVIEW_PUBLICATION" &&
    !offer.failedReasonCodes.some(reason => reason === "PARCEL_PROFILE_LIMIT_EXCEEDED" || reason === "TRUSTED_PACKAGE_SCHEDULED"));
  return (
    <OperationalPanel
      title="Product availability and packaging"
      description="Check publishing, price, photos, stock and packaging for each offer. Store checkout approval is recorded separately."
      action={
        <ProtectedStatus
          label={`${report.sellableCount} / ${report.offers.length} SELLABLE ON THIS PAGE`}
          tone={report.sellableCount > 0 ? "success" : "warning"}
        />
      }
    >
      {canSignPackages && pending.length > 0 && <nav aria-label="Packages to review" className="mb-4">
        <p className="text-sm font-semibold">Packaging to review on this page ({pending.length})</p>
        <ul className="flex flex-wrap gap-x-5">
          {pending.map(offer => <li key={offer.offerReference}>
            <a className="inline-flex min-h-11 items-center text-sm underline underline-offset-4" href={"#unit-" + encodeURIComponent(offer.offerReference)}>
              {offer.packaging.declarationRevision ? "Review " : "Measure "}{offer.storeSku}
            </a>
          </li>)}
        </ul>
      </nav>}
      {report.pageCount > 1 && <nav aria-label="Offer pages" className="mb-4 flex flex-wrap items-center gap-4 text-sm">
        {report.page > 1 && <Link className="underline" href={`?offerPage=${report.page - 1}#offer-diagnostics`}>Previous offers</Link>}
        <span>Page {report.page} of {report.pageCount} · {report.totalOffers} offers</span>
        {report.page < report.pageCount && <Link className="underline" href={`?offerPage=${report.page + 1}#offer-diagnostics`}>Next offers</Link>}
      </nav>}
      {report.trustedPackageLoadIssuesCount > 0 ? (
        <p className="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          Warning: {report.trustedPackageLoadIssuesCount} legacy or malformed{" "}
          <code className="font-mono">production_marketplace_trusted_packages_v*</code> record(s)
          failed schema validation and were isolated from classification.
        </p>
      ) : null}

      {report.offers.length === 0 ? (
        <p className="text-sm text-[var(--kt-text-soft)]">
          This store has no non-archived offers yet.
        </p>
      ) : (
        <div className="space-y-4">
          {report.offers.map((offer) => (
            <article
              key={offer.offerReference} id={"unit-" + offer.offerReference}
              className="scroll-mt-24 rounded-xl border border-[var(--kt-border)] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--kt-brand-navy)]">
                    {offer.title} · {offer.variantTitle}
                  </h3>
                  <p className="text-xs text-[var(--kt-text-soft)]">
                    SKU {offer.storeSku} · {offer.publicationStatus.replaceAll("_", " ").toLowerCase()} · {offer.fulfilmentMode.replaceAll("_", " ").toLowerCase()}
                  </p>
                </div>
                <ProtectedStatus
                  label={offer.sellableForCheckout ? "Ready for checkout" : "Needs attention"}
                  tone={offer.sellableForCheckout ? "success" : "warning"}
                />
              </div>

              {offer.listingState === "REVIEW_PUBLICATION" && (
                <p className="text-sm">This product needs one current publication. <Link className="underline" href={offer.productReviewHref}>Review this product</Link>.</p>
              )}
              {offer.listingState === "NEEDS_REFRESH" && (
                <p className="text-sm">The shop listing is missing or out of date. {canRefresh ? "Refresh it below." : "Ask a checkout reviewer to refresh it on the store detail page."}</p>
              )}
              {canRefresh && (offer.listingState === "NEEDS_REFRESH" || offer.listingState === "CURRENT") &&
                <RefreshStoreListing storeId={report.storeId} offerReference={offer.offerReference} version={offer.offerVersion} />}
              {!offer.packaging.trustedPackageMatched && offer.fulfilmentMode !== "STORE_PICKUP" && (
                <div className="space-y-2 text-sm">
                  <h4 className="font-semibold">Delivery packaging</h4>
                  {offer.packaging.declarationRevision && <>
                    <p>{offer.packaging.measuredByAdmin ? "Measured by KT Couriers" : "Submitted by seller"} · {offer.packaging.declarationDimensionsCm} cm · {offer.packaging.declarationWeightKg} kg</p>
                    <p className="break-words">{offer.packaging.description}</p>
                  </>}
                  {offer.listingState === "REVIEW_PUBLICATION" || offer.publicationStatus !== "PUBLISHED" || offer.offerStatus !== "ACTIVE" ?
                    <p>Publish the product and offer before activating packaging.</p>
                  : offer.failedReasonCodes.includes("PARCEL_PROFILE_LIMIT_EXCEEDED") ?
                    <p>Ask the seller to split or repack this item to meet courier limits.</p>
                  : offer.failedReasonCodes.includes("TRUSTED_PACKAGE_SCHEDULED") ?
                    <p>Packaging is scheduled. Check the start date in the review details.</p>
                  : offer.packaging.requiresCustomPacking ?
                    <p>This item needs a measurement for the minimum order or required options. <Link className="underline" href="/admin/marketplace-delivery-policy">Review the full package</Link></p>
                  : canSignPackages ?
                    <VendorPackageDecision key={offer.offerVersion + ":" + offer.packaging.declarationRevision}
                      storeId={report.storeId} offerReference={offer.offerReference} offerVersion={offer.offerVersion}
                      limits={report.packageLimits} revision={offer.packaging.declarationRevision} />
                  : offer.packaging.declarationRevision ?
                    <Link className="underline" href="/admin/marketplace-delivery-policy">Review delivery packaging</Link>
                  : <p>Ask the seller to submit measurements for {offer.storeSku} under Delivery packaging, or have a Super Admin record the packed size and weight here.</p>}
                </div>
              )}
              {offer.packaging.trustedPackageMatched && offer.fulfilmentMode !== "STORE_PICKUP" &&
                <div className="space-y-2 text-sm">
                  <p>Delivery packaging active for this offer.
                    {offer.packaging.declarationRevision && offer.packaging.trustedPackageAuthorityReference?.endsWith(":" + offer.packaging.declarationRevision) &&
                      <> {offer.packaging.declarationDimensionsCm} cm · {offer.packaging.declarationWeightKg} kg</>}</p>
                  {canSignPackages && offer.packaging.editableMeasurements && offer.packaging.declarationRevision &&
                    !offer.packaging.requiresCustomPacking && offer.offerStatus === "ACTIVE" && offer.publicationStatus === "PUBLISHED" &&
                    <details key={offer.offerVersion + ":" + offer.packaging.declarationRevision}>
                      <summary className="cursor-pointer py-2 font-medium">Correct KT Couriers measurements</summary>
                      <p className="mb-2">A change to the item used for checkout certification requires a fresh store check.</p>
                      <VendorPackageDecision storeId={report.storeId} offerReference={offer.offerReference} offerVersion={offer.offerVersion}
                        limits={report.packageLimits} correction={{ revision: offer.packaging.declarationRevision, measurements: offer.packaging.editableMeasurements }} />
                    </details>}
                </div>}
              {canSignPackages && !report.isQaAcceptance && offer.packaging.declarationRevision &&
                offer.packaging.removalVersion !== undefined && !offer.packaging.requiresCustomPacking &&
                !offer.failedReasonCodes.includes("TRUSTED_PACKAGE_SCHEDULED") &&
                <RemoveDeliveryPackage sku={offer.storeSku}
                  key={[offer.offerVersion, offer.packaging.declarationRevision, offer.packaging.removalVersion].join(":")}
                  target={{ storeId: report.storeId, offerReference: offer.offerReference, offerVersion: offer.offerVersion,
                    revision: offer.packaging.declarationRevision, expectedActiveVersion: offer.packaging.removalVersion }} />}
              {offer.failedReasonCodes.includes("INVENTORY_UNAVAILABLE") && <p className="text-sm">
                Ask the seller to check stock for {offer.storeSku} at an active location under Catalog → Inventory.
              </p>}
              {offer.listingState !== "REVIEW_PUBLICATION" && offer.checks.some(check => !check.passed && check.repairHref === offer.productReviewHref &&
                !check.code.includes("PACKAGE") && check.code !== "INVENTORY_UNAVAILABLE") &&
                <Link href={offer.productReviewHref} className="inline-block text-sm font-medium underline">Review product and pricing</Link>}
              <details className="space-y-3">
                <summary className="cursor-pointer text-sm font-medium">Review details and version history</summary>
              <p className="break-words text-xs">{offer.offerReference} · Offer revision {offer.offerVersion} · {offer.offerStatus}</p>
              {offer.failedReasonCodes.length > 0 ? (
                <div className="rounded bg-amber-50/70 px-3 py-2 text-xs text-amber-950">
                  <span className="font-semibold">Failed predicates: </span>
                  <span className="font-mono">{offer.failedReasonCodes.join(", ")}</span>
                </div>
              ) : null}

              <ul className="grid gap-2 text-xs sm:grid-cols-2">
                {offer.checks.map((chk) => (
                  <li
                    key={chk.code}
                    className={`rounded border p-2 ${
                      chk.passed
                        ? "border-emerald-200 bg-emerald-50/30"
                        : "border-amber-300 bg-amber-50/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 font-semibold">
                      <span>{chk.label}</span>
                      <span className={chk.passed ? "text-emerald-700" : "text-amber-800"}>
                        {chk.passed ? "PASS" : chk.code}
                      </span>
                    </div>
                    <p className="mt-1 text-[var(--kt-text-soft)]">{chk.detail}</p>
                  </li>
                ))}
              </ul>

              <div className="rounded bg-[var(--kt-surface-muted)] p-3 text-xs space-y-1">
                <p>
                  <span className="font-semibold">Saved measurements: </span>
                  {offer.packaging.declarationPresent
                    ? `${offer.packaging.declarationDimensionsCm} cm · ${offer.packaging.declarationWeightKg} kg (submitted ${offer.packaging.declarationSubmittedAt})`
                    : "None recorded"}
                </p>
                <p>
                  <span className="font-semibold">Trusted package candidates: </span>
                  {offer.packaging.candidateTrustedVersions.length > 0
                    ? offer.packaging.candidateTrustedVersions
                        .map(
                          (v) =>
                            `v${v.version} [${v.status}] offerRev=${v.publicationVersion} (${v.authorityReference}) starts ${v.effectiveFrom}`,
                        )
                        .join(" | ")
                    : "None"}
                </p>
              </div>

              {offer.repairLinks.length > 0 ? (
                <div className="flex flex-wrap gap-3 text-xs font-semibold">
                  {offer.repairLinks.map((lnk) => (
                    <Link
                      key={lnk.href}
                      href={lnk.href}
                      className="text-[var(--kt-brand-blue)] underline underline-offset-4"
                    >
                      Repair: {lnk.label}
                    </Link>
                  ))}
                </div>
              ) : null}
              </details>
            </article>
          ))}
        </div>
      )}
    </OperationalPanel>
  );
}
