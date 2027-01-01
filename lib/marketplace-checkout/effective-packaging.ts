import { PACKAGING_PREFIX } from "@/lib/catalog/packaging-keys";
import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import type { TrustedPackageVersion } from "./parcel-classification";

export function packagingPeriodEnded(effectiveTo: string | null, now: number): boolean {
  return effectiveTo !== null && Date.parse(effectiveTo) <= now;
}

export function pickEffectiveActivePackageVersion(
  versions: readonly TrustedPackageVersion[],
  now: Date,
): TrustedPackageVersion | null {
  const active = versions
    .filter(
      (version) =>
        version.status === "ACTIVE" &&
        version.approvedByUserId &&
        hasPolicyApproval(version.createdByUserId, version.approvedByUserId, version.ownerApproved) &&
        version.approvedAt &&
        new Date(version.effectiveFrom) <= now &&
        (!version.effectiveTo || new Date(version.effectiveTo) > now),
    )
    .sort((left, right) => right.version - left.version);
  return active[0] ?? null;
}

export function introducesSyntheticPackage(target: TrustedPackageVersion, active: TrustedPackageVersion | null) {
  const unchanged = new Set(active?.packages.map(p => JSON.stringify(p)));
  return target.packages.some(p =>
    (p.qaScope?.qaAcceptanceOnly || p.authorityReference.startsWith("qa-synthetic-pkg:")) &&
    !unchanged.has(JSON.stringify(p)));
}

/** The seller and the review queue should agree on precisely which submitted
 * unit was signed. A newer SKU revision, selected options or a different
 * measurement must never inherit the previous "approved" label. */
export function matchesReviewedUnit(
  active: TrustedPackageVersion | null,
  unit: Pick<import("@/lib/services/catalog-packaging.service").PackagingDeclaration,
    "storeId" | "offerReference" | "revision" | "lengthCm" | "widthCm" | "heightCm" | "weightKg">,
  offerVersion: number,
  variantReference: string,
) {
  return Boolean(active?.packages.some(p => !p.modifiers.length && !p.qaScope && p.storeId === unit.storeId &&
    p.offerReference === unit.offerReference && p.publicationVersion === String(offerVersion) &&
    p.variantReference === variantReference && p.authorityReference === PACKAGING_PREFIX + unit.offerReference + ":" + unit.revision &&
    p.lengthCm === unit.lengthCm && p.widthCm === unit.widthCm && p.heightCm === unit.heightCm && p.weightKg === unit.weightKg));
}
