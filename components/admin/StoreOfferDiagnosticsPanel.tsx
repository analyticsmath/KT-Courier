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
              key={offer.offerReference}
              className="rounded-xl border border-[var(--kt-border)] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--kt-brand-navy)]">
                    {offer.title} · {offer.variantTitle}
                  </h3>
                  <p className="text-xs text-[var(--kt-text-soft)] font-mono">
                    {offer.offerReference} · SKU {offer.storeSku} · offer rev v{offer.offerVersion} ·{" "}
                    {offer.offerStatus}/{offer.publicationStatus} · {offer.fulfilmentMode}
                  </p>
                </div>
                <ProtectedStatus
                  label={offer.sellableForCheckout ? "SELLABLE_FOR_CHECKOUT" : "BLOCKED"}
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
                  {offer.packaging.declarationRevision ? <>
                    <p>{offer.packaging.declarationDimensionsCm} cm · {offer.packaging.declarationWeightKg} kg</p>
                    <p className="break-words">{offer.packaging.description}</p>
                    {offer.publicationStatus !== "PUBLISHED" || offer.offerStatus !== "ACTIVE" ?
                      <p>Publish the product and offer first. These measurements will be ready for review here.</p>
                    : offer.failedReasonCodes.includes("PARCEL_PROFILE_LIMIT_EXCEEDED") ?
                      <p>Ask the seller to split or repack this item to meet courier limits.</p>
                    : offer.failedReasonCodes.includes("TRUSTED_PACKAGE_SCHEDULED") ?
                      <p>Packaging is scheduled. Check the start date in the review details.</p>
                    : offer.packaging.requiresCustomPacking ?
                      <p>This offer needs measurements for the minimum order or required options. <Link className="underline" href="/admin/marketplace-delivery-policy">Review the full package</Link></p>
                    : canSignPackages ?
                      <VendorPackageDecision key={offer.offerVersion + ":" + offer.packaging.declarationRevision}
                        storeId={report.storeId} offerReference={offer.offerReference} offerVersion={offer.offerVersion}
                        revision={offer.packaging.declarationRevision} />
                    : <Link className="underline" href="/admin/marketplace-delivery-policy">Review delivery packaging</Link>}
                  </> : <p>Ask the seller to select this SKU under Delivery packaging, enter the packed dimensions,
                    weight and a description of at least 10 characters, then choose Submit package for review.</p>}
                </div>
              )}
              <details className="space-y-3">
                <summary className="cursor-pointer text-sm font-medium">Review details and version history</summary>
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
                  <span className="font-semibold">Vendor declaration: </span>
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
                            `v${v.version} [${v.status}] offerRev=${v.publicationVersion} (${v.authorityReference})`,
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
