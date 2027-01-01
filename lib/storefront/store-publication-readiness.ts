import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { pickupCertificationFingerprint } from "@/lib/admin/store-checkout-certification.service";
import { REAL_CHECKOUT_PROOF_EVIDENCE_TYPE } from "@/lib/admin/store-checkout-proof-constants";
import {
  completeStorePickupAddress,
  type StorePickupAddressCandidate,
} from "@/lib/marketplace-checkout/store-pickup-selection";

export type PublicStoreCheckoutCertificate = Readonly<{
  status: string;
  evidenceType?: string | null;
  pickupAddressId: string;
  pickupFingerprint: string;
  preparedByUserId: string;
  ownerApproved?: boolean;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  expiresAt: Date;
  routeEvidenceDigest: string | null;
  checkoutEvidenceDigest: string | null;
  engineProofDigest?: string | null;
  proofOfferReference?: string | null;
  proofPriceVersionReference?: string | null;
  proofMetadata?: unknown;
  sourceCommerceReadinessRevision?: number | null;
  globalPolicyRevision?: number | null;
}>;

export function isQaOnlyCheckoutProofMetadata(metadata: unknown): boolean {
  return Boolean(
    metadata &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      (metadata as { qaAcceptanceOnly?: unknown }).qaAcceptanceOnly === true,
  );
}

export type StoreSellerIdentityReadinessFact = Readonly<{
  status: string;
  effectiveFrom: Date;
  effectiveUntil?: Date | null;
}> | null | undefined;

export type StoreOperationalPolicyReadinessFact = Readonly<{
  status: string;
  effectiveFrom: Date;
  effectiveUntil?: Date | null;
}> | null | undefined;

export function isStoreSellerIdentityEffective(
  identity: StoreSellerIdentityReadinessFact,
  now = new Date(),
): boolean {
  if (!identity) return false;
  return (
    identity.status === "APPROVED" &&
    identity.effectiveFrom instanceof Date &&
    identity.effectiveFrom.getTime() <= now.getTime() &&
    (!identity.effectiveUntil || identity.effectiveUntil.getTime() > now.getTime())
  );
}

export function describeApprovedSellerWindow(
  identity: NonNullable<StoreSellerIdentityReadinessFact>,
  now = new Date(),
): string {
  const date = (value: Date) => value.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const state = isStoreSellerIdentityEffective(identity, now)
    ? "Currently effective"
    : identity.effectiveFrom > now ? "Scheduled" : "Expired";
  return state + " · From " + date(identity.effectiveFrom) +
    (identity.effectiveUntil ? " until " + date(identity.effectiveUntil) : " · No end date");
}

export function isStoreOperationalPolicyEffective(
  policy: StoreOperationalPolicyReadinessFact,
  now = new Date(),
): boolean {
  if (!policy) return false;
  return (
    policy.status === "ACTIVE" &&
    policy.effectiveFrom instanceof Date &&
    policy.effectiveFrom.getTime() <= now.getTime() &&
    (!policy.effectiveUntil || policy.effectiveUntil.getTime() > now.getTime())
  );
}

type CheckoutCertificationFacts = Readonly<{
  pickup: StorePickupAddressCandidate | null;
  certification: PublicStoreCheckoutCertificate | null;
  storeCommerceReadinessRevision: number;
  currentGlobalPolicyRevision: number;
  isQaAcceptanceStore?: boolean;
  now?: Date;
}>;

/** Public Live status must not be based on legacy ACTIVE flags or a map pin
 * alone. It requires independently reviewed route AND paid-checkout receipts
 * bound to the exact current store-owned collection point, plus an effective
 * approved seller legal identity and active operational policy.
 *
 * An expired/revoked certificate also invalidates a previously-built
 * projection; reading the storefront must separately recheck this authority
 * when serving documents cached before expiry.
 */
export function isStorePubliclyCheckoutReady(input: CheckoutCertificationFacts & Readonly<{
  status: string;
  name: string;
  documentsCount: number;
  operatingHoursConfigured: boolean;
  businessContactReady: boolean;
  hasApprovedSellerIdentity: boolean;
  hasActiveOperationalPolicy: boolean;
  hasActiveCommissionPlan: boolean;
}>): boolean {
  if (
    input.operatingHoursConfigured !== true || input.businessContactReady !== true ||
    input.hasApprovedSellerIdentity !== true ||
    input.hasActiveOperationalPolicy !== true ||
    input.hasActiveCommissionPlan !== true
  ) {
    return false;
  }
  if (input.status !== "ACTIVE" || input.name.trim().length === 0 ||
      !Number.isSafeInteger(input.documentsCount) || input.documentsCount <= 0) return false;
  return isStoreCheckoutCertificationCurrent(input);
}

/** Keep the admin gate and renewal prompt aligned with the storefront,
 * independent of unrelated conditions such as stock and store hours. */
export function isStoreCheckoutCertificationCurrent(input: CheckoutCertificationFacts): boolean {
  const { pickup, certification } = input;
  const now = input.now ?? new Date();
  if (
    !Number.isSafeInteger(input.storeCommerceReadinessRevision) ||
    input.storeCommerceReadinessRevision < 1 ||
    !Number.isSafeInteger(input.currentGlobalPolicyRevision) ||
    input.currentGlobalPolicyRevision < 1
  ) {
    return false;
  }
  if (!pickup?.id || !pickup.storeId || pickup.type !== "PICKUP" ||
      !completeStorePickupAddress(pickup) || !certification) return false;
  if (input.isQaAcceptanceStore !== true && isQaOnlyCheckoutProofMetadata(certification.proofMetadata)) {
    return false;
  }
  if (certification.status !== "APPROVED" ||
      certification.evidenceType !== REAL_CHECKOUT_PROOF_EVIDENCE_TYPE ||
      !certification.approvedByUserId || !certification.preparedByUserId ||
      !hasPolicyApproval(certification.preparedByUserId, certification.approvedByUserId, certification.ownerApproved) ||
      !(certification.approvedAt instanceof Date) ||
      !Number.isFinite(certification.approvedAt.getTime()) ||
      certification.approvedAt.getTime() > now.getTime() ||
      !(certification.expiresAt instanceof Date) ||
      !Number.isFinite(certification.expiresAt.getTime()) ||
      certification.expiresAt.getTime() <= now.getTime() ||
      !/^[a-f0-9]{64}$/.test(certification.routeEvidenceDigest ?? "") ||
      !/^[a-f0-9]{64}$/.test(certification.checkoutEvidenceDigest ?? "") ||
      !/^[a-f0-9]{64}$/.test(certification.engineProofDigest ?? "") ||
      typeof certification.proofOfferReference !== "string" ||
      certification.proofOfferReference.trim().length === 0 ||
      typeof certification.proofPriceVersionReference !== "string" ||
      certification.proofPriceVersionReference.trim().length === 0 ||
      certification.sourceCommerceReadinessRevision !== input.storeCommerceReadinessRevision ||
      certification.globalPolicyRevision !== input.currentGlobalPolicyRevision ||
      certification.pickupAddressId !== pickup.id) return false;
  try {
    return certification.pickupFingerprint === pickupCertificationFingerprint(pickup);
  } catch {
    return false;
  }
}
