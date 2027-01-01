import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import type { StoreOfferCounts } from "@/lib/storefront/sql-store-publication";
import { pickupCertificationFingerprint } from "@/lib/admin/store-checkout-certification.service";
import { REAL_CHECKOUT_PROOF_EVIDENCE_TYPE } from "@/lib/admin/store-checkout-proof-constants";
import { describeStoreCollectionEvidence } from "@/lib/admin/store-pickup-readiness";
import {
  isQaOnlyCheckoutProofMetadata,
  isStorePubliclyCheckoutReady,
  type PublicStoreCheckoutCertificate,
} from "@/lib/storefront/store-publication-readiness";
import type { StorePickupAddressCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";

export type AdminStoreCheckoutFacts = Readonly<{
  status: string;
  name: string;
  publishedOfferCount: number;
  offerCounts?: StoreOfferCounts;
  indexedCheckoutOffers?: number;
  pickup: StorePickupAddressCandidate | null;
  certification: PublicStoreCheckoutCertificate | null;
  operatingHoursConfigured: boolean;
  businessContactReady: boolean;
  hasApprovedSellerIdentity: boolean;
  hasActiveOperationalPolicy: boolean;
  hasActiveCommissionPlan: boolean;
  storeCommerceReadinessRevision: number;
  currentGlobalPolicyRevision: number;
  isQaAcceptanceStore?: boolean;
  now?: Date;
}>;

/** Read-only operational reasons for the admin store inventory.
 * No reason returned here is a substitute for the server's actual route
 * and payment check when the customer submits a checkout.
 */
export function describeStoreCheckoutBlockers(input: AdminStoreCheckoutFacts): string[] {
  const blockers: string[] = [];
  if (input.status !== "ACTIVE") blockers.push("Store account needs activation");
  if (!input.name.trim()) blockers.push("Store name missing");
  if (!input.operatingHoursConfigured) blockers.push("Valid trading and collection hours required");
  if (!input.businessContactReady) blockers.push("Business contact name, valid email and phone are required");
  const counts = input.offerCounts;
  const sellableCount = input.indexedCheckoutOffers ?? counts?.sellable ?? input.publishedOfferCount;
  if (!Number.isSafeInteger(sellableCount) || sellableCount < 1) {
    blockers.push(offerReadinessReason(counts, input.indexedCheckoutOffers));
  }
  if (input.hasApprovedSellerIdentity !== true) {
    blockers.push("Approved legal seller identity missing or expired");
  }
  if (input.hasActiveOperationalPolicy !== true) {
    blockers.push("Active store order operational policy missing or expired");
  }
  if (input.hasActiveCommissionPlan !== true) {
    blockers.push("Active store commission plan missing or expired");
  }

  const collection = describeStoreCollectionEvidence(input.pickup);
  if (!collection.checkoutPickupConfigured) blockers.push(...collection.missing);

  const cert = input.certification;
  const now = input.now ?? new Date();
  if (!cert) {
    blockers.push("Run the checkout and delivery check");
  } else {
    if (cert.status !== "APPROVED" || !cert.preparedByUserId || !cert.approvedByUserId ||
      !(cert.approvedAt instanceof Date) || !Number.isFinite(cert.approvedAt.getTime()) ||
      cert.approvedAt.getTime() > now.getTime() ||
      !hasPolicyApproval(cert.preparedByUserId, cert.approvedByUserId, cert.ownerApproved) ||
      !/^[a-f0-9]{64}$/.test(cert.routeEvidenceDigest ?? "") ||
      !/^[a-f0-9]{64}$/.test(cert.checkoutEvidenceDigest ?? "")) {
      blockers.push("Review and approve the checkout result");
    }
    if (cert.evidenceType !== REAL_CHECKOUT_PROOF_EVIDENCE_TYPE) {
      blockers.push("Real sellable-offer checkout proof required");
    }
    if (input.isQaAcceptanceStore !== true && isQaOnlyCheckoutProofMetadata(cert.proofMetadata)) {
      blockers.push("QA-only sandbox certification cannot qualify a commercial store");
    }
    if (!/^[a-f0-9]{64}$/.test(cert.engineProofDigest ?? "") ||
      typeof cert.proofOfferReference !== "string" || cert.proofOfferReference.trim().length === 0 ||
      typeof cert.proofPriceVersionReference !== "string" || cert.proofPriceVersionReference.trim().length === 0) {
      blockers.push("Verified sellable-offer checkout engine proof incomplete");
    }
    if (cert.sourceCommerceReadinessRevision !== input.storeCommerceReadinessRevision) {
      blockers.push("Store catalog, pricing, pickup, or commercial readiness changed since certification");
    }
    if (cert.globalPolicyRevision !== input.currentGlobalPolicyRevision) {
      blockers.push("Platform delivery, tax, or operational policy changed since certification");
    }
    if (!(cert.expiresAt instanceof Date) || !Number.isFinite(cert.expiresAt.getTime()) ||
      cert.expiresAt.getTime() <= now.getTime()) blockers.push("Checkout certification expired");
    if (input.pickup?.id && cert.pickupAddressId !== input.pickup.id) {
      blockers.push("Collection address changed since checkout certification");
    } else if (collection.checkoutPickupConfigured && input.pickup) {
      try {
        if (cert.pickupFingerprint !== pickupCertificationFingerprint(input.pickup)) {
          blockers.push("Reconfirm the saved pickup against current approved checkout evidence");
        }
      } catch {
        blockers.push("Pickup ownership or map details could not be verified for checkout certification");
      }
    }
  }

  if (!isStorePubliclyCheckoutReady({
    status: input.status,
    name: input.name,
    documentsCount: sellableCount,
    pickup: input.pickup,
    certification: input.certification,
    operatingHoursConfigured: input.operatingHoursConfigured,
    businessContactReady: input.businessContactReady,
    hasApprovedSellerIdentity: input.hasApprovedSellerIdentity,
    hasActiveOperationalPolicy: input.hasActiveOperationalPolicy,
    hasActiveCommissionPlan: input.hasActiveCommissionPlan,
    storeCommerceReadinessRevision: input.storeCommerceReadinessRevision,
    currentGlobalPolicyRevision: input.currentGlobalPolicyRevision,
    isQaAcceptanceStore: input.isQaAcceptanceStore,
    now,
  }) && blockers.length === 0) {
    // A readiness mismatch alone does not establish that a pickup changed.
    blockers.push("Checkout certification could not be verified against current store and policy records");
  }
  return blockers;
}

export function offerReadinessReason(counts?: StoreOfferCounts, indexedCheckoutOffers?: number): string {
  if (!counts?.published) return "No published products available";
  if (!counts.searchable) return "No active searchable product documents";
  if (!counts.current) return "No searchable offer matches its current price and enabled category module";
  if (!counts.sellable) return "No current offer has enough stock at an active location for its minimum quantity";
  if (indexedCheckoutOffers === 0) return "No stocked listing matches a checkout-eligible offer at the current price. Check delivery packaging, product media and required options under Product availability and packaging.";
  return "At least one offer meets pricing and stock requirements";
}
