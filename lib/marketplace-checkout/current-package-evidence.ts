import type { Prisma } from "@prisma/client";
import { PACKAGE_HOLD_PREFIX, PACKAGING_PREFIX } from "@/lib/catalog/packaging-keys";
import type { TrustedPackageVersion } from "./parcel-classification";

// Recheck withdrawals even for carts created before a seller edit or deletion.
// A single indexed read covers the current page/cart regardless of how many
// historic signed versions contain the offer. Never rewrite the audit records.
export async function currentPackageEvidence(
  db: Pick<Prisma.TransactionClient, "systemSetting">,
  versions: readonly TrustedPackageVersion[],
  storeId: string,
  offerReferences: readonly string[],
): Promise<TrustedPackageVersion[]> {
  const references = new Set(offerReferences);
  if (!references.size || !versions.length) return [...versions];
  const keys = [...references].flatMap(ref => [PACKAGING_PREFIX + ref, PACKAGE_HOLD_PREFIX + ref]);
  const rows = await db.systemSetting.findMany({
    where: { key: { in: keys } }, select: { key: true, value: true },
  });
  const settings = new Map(rows.map(row => [row.key, row.value]));
  const held = (reference: string) => settings.has(PACKAGE_HOLD_PREFIX + reference);
  return versions.map(version => ({
    ...version,
    packages: version.packages.filter(entry => {
      if (entry.storeId !== storeId || !references.has(entry.offerReference)) return false;
      if (held(entry.offerReference)) return false;
      if (!entry.authorityReference.startsWith(PACKAGING_PREFIX)) return true;
      const key = PACKAGING_PREFIX + entry.offerReference;
      const unit = settings.get(key) as { revision?: string; storeId?: string; offerReference?: string } | null;
      return Boolean(unit?.revision && unit.storeId === storeId && unit.offerReference === entry.offerReference &&
        entry.authorityReference === key + ":" + unit.revision);
    }),
    bundles: version.bundles?.filter(bundle => bundle.storeId === storeId &&
      bundle.lines.every(line => references.has(line.offerReference) && !held(line.offerReference))),
  }));
}
