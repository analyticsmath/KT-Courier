import { hasPolicyApproval } from "@/lib/auth/policy-approval";
/** Common review facts for readiness diagnostics and commission scope.
 * This is not a substitute for the full public checkout predicate: address,
 * seller identity, pricing and proof fingerprints are enforced at publication.
 */
export type StoreCertificationReview = Readonly<{
  status: string;
  preparedByUserId: string;
  ownerApproved?: boolean;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  expiresAt: Date;
}>;

export const storeCertificationReviewSelect = {
  status: true,
  preparedByUserId: true,
  ownerApproved: true,
  approvedByUserId: true,
  approvedAt: true,
  expiresAt: true,
} as const;

export function inspectStoreCertificationReview(cert: StoreCertificationReview, now: Date) {
  const approvedAt = cert.approvedAt?.getTime();
  const expiresAt = cert.expiresAt?.getTime();
  return {
    approved: cert.status === "APPROVED" && approvedAt !== undefined &&
      Number.isFinite(approvedAt) && approvedAt <= now.getTime(),
    independent: Boolean(cert.preparedByUserId && cert.approvedByUserId &&
      hasPolicyApproval(cert.preparedByUserId, cert.approvedByUserId, cert.ownerApproved)),
    current: expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > now.getTime(),
  };
}

export function hasCurrentIndependentStoreReview(cert: StoreCertificationReview | null | undefined, now: Date) {
  if (!cert) return false;
  const review = inspectStoreCertificationReview(cert, now);
  return review.approved && review.independent && review.current;
}
