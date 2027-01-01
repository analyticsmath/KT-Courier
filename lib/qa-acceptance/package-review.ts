import { introducesSyntheticPackage } from "@/lib/marketplace-checkout/effective-packaging";
import type { Prisma } from "@prisma/client";
import type { TrustedPackageVersion } from "@/lib/marketplace-checkout/parcel-classification";
import { PlatformError } from "@/lib/client-platform/contracts";

type PackageEntry = TrustedPackageVersion["packages"][number];

export function selectionKey(pkg: PackageEntry) {
  return JSON.stringify([
    pkg.storeId, pkg.offerReference, pkg.variantReference,
    [...pkg.modifiers].sort((a, b) => a.optionReference.localeCompare(b.optionReference)),
  ]);
}

// A QA review can change exactly one synthetic selection. Never introduce,
// delete or modify an unrelated commercial package, bundle or expiry.
export function qaPackageChange(target: TrustedPackageVersion, active: TrustedPackageVersion | null) {
  if (target.status !== "DRAFT" && target.status !== "APPROVED") return null;
  if (target.version <= (active?.version ?? 0) ||
      target.effectiveTo !== (active?.effectiveTo ?? null) ||
      JSON.stringify(target.bundles ?? []) !== JSON.stringify(active?.bundles ?? [])) return null;
  const previous = new Map((active?.packages ?? []).map(p => [selectionKey(p), JSON.stringify(p)]));
  let change: PackageEntry | null = null;
  for (const entry of target.packages) {
    const key = selectionKey(entry);
    const old = previous.get(key);
    previous.delete(key);
    if (old === JSON.stringify(entry)) continue;
    if (change || !entry.qaScope?.qaAcceptanceOnly || entry.qaScope.storeId !== entry.storeId ||
        entry.authorityReference !== `qa-synthetic-pkg:${entry.qaScope.runReference}:${entry.offerReference}:v${entry.publicationVersion}`) return null;
    change = entry;
  }
  return previous.size === 0 ? change : null;
}

// Both the QA dashboard and the regular administrator review screen use this
// guard in the packaging transaction, after acquiring the shared version lock.
export async function validateQaPackageReview(
  tx: Prisma.TransactionClient,
  target: TrustedPackageVersion,
  active: TrustedPackageVersion | null,
  qaOnly: boolean,
) {
  if (!qaOnly) {
    if (!introducesSyntheticPackage(target, active)) return;
  }
  if (target.ownerApproved) {
    throw new PlatformError("INDEPENDENT_REVIEW_REQUIRED", "A second administrator must review synthetic QA measurements.", 403);
  }
  const entry = qaPackageChange(target, active);
  if (!entry?.qaScope) {
    throw new PlatformError("QA_ISOLATION_VIOLATION", "This version does not contain a single isolated QA change against current packaging.", 409);
  }
  const [run, vendor, offer] = await Promise.all([
    tx.qaAcceptanceRun.findUnique({ where: { publicReference: entry.qaScope.runReference } }),
    tx.qaAcceptancePrincipal.findFirst({
      where: { storeId: entry.storeId, role: "VENDOR", active: true, revokedAt: null },
      select: { id: true },
    }),
    tx.storeCatalogOffer.findUnique({
      where: { publicReference: entry.offerReference },
      select: { status: true, publicationStatus: true, storeId: true, version: true,
        store: { select: { isQaAcceptance: true } }, variant: { select: { publicReference: true } } },
    }),
  ]);
  if (run?.status !== "ACTIVE" || (run.storeId && run.storeId !== entry.storeId) || !vendor ||
      !offer?.store.isQaAcceptance || offer.storeId !== entry.storeId || offer.status !== "ACTIVE" ||
      offer.publicationStatus !== "PUBLISHED" || offer.variant.publicReference !== entry.variantReference ||
      String(offer.version) !== entry.publicationVersion) {
    throw new PlatformError("QA_ISOLATION_VIOLATION", "Refresh and check the active QA run, vendor and published offer revision.", 409);
  }
}
