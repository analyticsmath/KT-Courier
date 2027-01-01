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
