import type { TrustedPackageVersion } from "./parcel-classification";

export function pickEffectiveActivePackageVersion(
  versions: readonly TrustedPackageVersion[],
  now: Date,
): TrustedPackageVersion | null {
  const active = versions
    .filter(
      (version) =>
        version.status === "ACTIVE" &&
        version.approvedByUserId &&
        version.approvedByUserId !== version.createdByUserId &&
        version.approvedAt &&
        new Date(version.effectiveFrom) <= now &&
        (!version.effectiveTo || new Date(version.effectiveTo) > now),
    )
    .sort((left, right) => right.version - left.version);
  return active[0] ?? null;
}
