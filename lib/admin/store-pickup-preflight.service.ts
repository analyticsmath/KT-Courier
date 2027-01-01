import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import { createHash } from "node:crypto";
import { computeStorePickupFingerprint } from "./store-pickup-fingerprint";
import { getGlobalCommercePolicyRevision } from "./commerce-readiness-revision";
import { REAL_CHECKOUT_PROOF_EVIDENCE_TYPE } from "./store-checkout-proof-constants";
import { prisma } from "@/lib/db/prisma";
import { selectStorePickupCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";
import { describeStoreCollectionEvidence } from "@/lib/admin/store-pickup-readiness";
import { evaluateStorePickupPreflight } from "@/lib/admin/store-operational-preflight";
import { checkDeliveryZone } from "@/lib/maps/delivery-zone.service";
import type { DeliveryZoneCheckResult } from "@/lib/maps/google-maps.types";
import { deliveryCatalog } from "@/lib/client-platform/delivery.service";
import {
  resolveVerifiedStorePickupCoordinates,
  type StorePickupCoordinateResolver,
} from "@/lib/marketplace-checkout/verified-store-pickup-coordinates";
import { checkStoreRepresentativeRoute, type StoreRepresentativeRouteCalculator } from "./store-representative-route";
import { isActiveDeliveryServiceForPickup } from "./store-service-matching";

export type StorePickupPreflightOptions = Readonly<{
  coordinateResolver?: StorePickupCoordinateResolver;
  zoneChecker?: (lat: number, lng: number) => Promise<DeliveryZoneCheckResult>;
  routeCalculator?: StoreRepresentativeRouteCalculator;
  serviceCatalogLoader?: () => Promise<
    ReadonlyArray<{
      id: string;
      version: number;
      active: boolean;
      provinces: readonly string[];
      regionIds: readonly string[];
    }>
  >;
}>;

/**
 * This read-only operation does not modify store status, persist geocoding
 * results, create a quote, approve a seller, or make a customer payment.
 */
export async function getStorePickupOperationalPreflight(
  storeId: string,
  options?: StorePickupPreflightOptions,
) {
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: {
      id: true,
      status: true,
      contactName: true,
      contactEmail: true,
      contactPhone: true,
      operatingHours: true,
      commerceReadinessRevision: true,
      defaultPickupAddress: true,
      savedAddresses: { where: { type: "PICKUP" } },
      checkoutCertification: {
        select: {
          status: true,
          expiresAt: true,
          approvedAt: true,
          ownerApproved: true,
          approvedByUserId: true,
          preparedByUserId: true,
          pickupAddressId: true,
          pickupFingerprint: true,
          sourceCommerceReadinessRevision: true,
          globalPolicyRevision: true,
          evidenceType: true,
          coverageRegionId: true,
          serviceSignature: true,
          routeEvidenceDigest: true,
          checkoutEvidenceDigest: true,
          engineProofDigest: true,
        },
      },
    },
  });
  if (!store) return null;
  const pickup = selectStorePickupCandidate(store.id, store.defaultPickupAddress, store.savedAddresses);
  const evidence = describeStoreCollectionEvidence(pickup);
  const pickupFingerprint = computeStorePickupFingerprint(pickup);
  const suburbValid = !evidence.missing.includes("Suburb / area missing");
  const postalCodeValid = !evidence.missing.includes("Postal code missing");
  const mapCoordinatesValid = !evidence.missing.includes("Map coordinates missing");
  let area: "NOT_CHECKED" | "COVERED" | "UNVERIFIED" = "NOT_CHECKED";
  let pickupRegionName: string | null = null;
  let pickupRegionId: string | null = null;
  let matchingServiceCount = 0;
  let matchingServiceVersions: string[] = [];
  let routeFeasibility: Awaited<ReturnType<typeof checkStoreRepresentativeRoute>> | null = null;

  if (pickup && evidence.checkoutPickupConfigured) {
    try {
      const verifiedCoordinates = await resolveVerifiedStorePickupCoordinates(
        pickup,
        options?.coordinateResolver,
      );
      const checkZone = options?.zoneChecker ?? checkDeliveryZone;
      const decision = verifiedCoordinates
        ? await checkZone(verifiedCoordinates.latitude, verifiedCoordinates.longitude)
        : null;
      if (decision?.matched && decision.regionId && decision.withinMaxDistance === true) {
        area = "COVERED";
        pickupRegionName = decision.regionName;
        pickupRegionId = decision.regionId ?? null;
        const loadServices = options?.serviceCatalogLoader ?? deliveryCatalog;
        const services = await loadServices();
        const matching = services.filter(
          service => isActiveDeliveryServiceForPickup(service, pickup.province, decision.regionId!),
        );
        matchingServiceCount = matching.length;
        matchingServiceVersions = matching.map(service => service.id + ":" + service.version).sort();
        if (matching.length && verifiedCoordinates) routeFeasibility = await checkStoreRepresentativeRoute(decision.regionId, verifiedCoordinates, options?.routeCalculator, checkZone);
      } else {
        area = "UNVERIFIED";
      }
    } catch {
      // Configuration/provider outage is not proof of coverage.
      area = "UNVERIFIED";
      pickupRegionName = null;
      matchingServiceCount = 0;
    }
  }

  const now = new Date();
  const cert = store.checkoutCertification;
  const globalPolicyRevision = cert ? await getGlobalCommercePolicyRevision() : null;
  const serviceSignature = matchingServiceVersions.length ? createHash("sha256").update(JSON.stringify(matchingServiceVersions)).digest("hex") : null;
  const certApproved = Boolean(
    cert &&
      cert.status === "APPROVED" &&
      cert.approvedAt && cert.approvedAt <= now &&
      cert.approvedByUserId &&
      hasPolicyApproval(cert.preparedByUserId, cert.approvedByUserId, cert.ownerApproved) &&
      cert.expiresAt > now &&
      pickup?.id && pickupFingerprint && cert.pickupAddressId === pickup.id && cert.pickupFingerprint === pickupFingerprint &&
      pickupRegionId && cert.coverageRegionId === pickupRegionId && serviceSignature && cert.serviceSignature === serviceSignature &&
      cert.evidenceType === REAL_CHECKOUT_PROOF_EVIDENCE_TYPE &&
      cert.sourceCommerceReadinessRevision === store.commerceReadinessRevision && cert.globalPolicyRevision === globalPolicyRevision &&
      /^[a-f0-9]{64}$/.test(cert.engineProofDigest ?? "") &&
      /^[a-f0-9]{64}$/.test(cert.routeEvidenceDigest ?? "") &&
      /^[a-f0-9]{64}$/.test(cert.checkoutEvidenceDigest ?? ""),
  );

  return {
    storeId,
    accountStatus: store.status,
    ...evaluateStorePickupPreflight({
      status: store.status,
      hasContact: hasCompleteStoreBusinessContact(store),
      pickupConfigured: Boolean(pickup) && !evidence.missing.some(item => ["Street address missing", "City missing", "Province missing", "Country not supported"].includes(item)),
      suburbValid,
      postalCodeValid,
      mapCoordinatesValid,
      area,
      matchingServiceCount,
      operatingHours: store.operatingHours,
      routeVerified: routeFeasibility?.verified === true,
      checkoutCertified: certApproved,
      independentHoursReviewRecorded: certApproved,
    }),
    routeFeasibility,
    pickupAddressId: pickup?.id ?? null,
    pickupFingerprint,
    pickupRegionName,
    pickupRegionId,
    matchingServiceCount,
    matchingServiceVersions,
  };
}

/** Save feedback must not turn a successful database mutation into a failed
 * save when an external route provider is temporarily unavailable. */
export async function getStorePickupSaveFeedback(storeId: string) {
  try {
    const readiness = await getStorePickupOperationalPreflight(storeId);
    if (readiness) {
      return {
        verified: readiness.routeVerified,
        checkedAt: readiness.routeFeasibility?.checkedAt ?? null,
        message: readiness.routeVerified
          ? readiness.checkoutCertified
            ? "Current representative courier route verified and checkout evidence is current."
            : "Current representative courier route verified. Checkout approval is still required for publication."
          : readiness.routeFeasibility
            ? "The current representative courier route could not be verified. Recheck pickup readiness before requesting checkout approval."
            : "The route was not checked. Complete the collection address, covered area and active courier service in pickup readiness.",
      };
    }
  } catch {
    // Provider/database read failure does not undo the saved profile.
  }
  return { verified: false, checkedAt: null, message: "Details saved, but pickup readiness could not be checked. Retry from the pickup address and readiness screens." };
}
