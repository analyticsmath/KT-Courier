import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import { parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";
import { getStoreCommissionReadiness } from "@/lib/admin/store-commission-readiness";
import type { Prisma } from "@prisma/client";
import { getGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { selectStorePickupAddress } from "@/lib/marketplace-checkout/store-pickup-selection";
import {
  isStoreOperationalPolicyEffective,
  isStorePubliclyCheckoutReady,
  isStoreSellerIdentityEffective,
} from "@/lib/storefront/store-publication-readiness";

type StoreLiveCheckDb = Pick<
  Prisma.TransactionClient,
  | "store"
  | "storeSellerLegalIdentity"
  | "storeOrderOperationalPolicy"
  | "commissionPlan"
  | "subscriptionEntitlementGrant"
  | "storeCatalogOffer"
  | "systemSetting"
>;

/**
 * A hold may keep the owner's already accepted checkout alive after the last
 * unit was reserved. This is not a public listing entitlement and must never
 * be constructed from request fields or used for a fresh cart review.
 */
export type AcceptedStoreInventoryHold = Readonly<{
  checkoutId: string;
  commercialFingerprint: string;
  offerReferences: readonly string[];
}>;

export function sellableStoreOfferWhere(storeId: string, at: Date, hold?: AcceptedStoreInventoryHold): Prisma.StoreCatalogOfferWhereInput {
  const inventory: Prisma.StoreCatalogOfferWhereInput[] = [
    { OR: [
      { inventoryTrackingMode: "UNTRACKED", inventoryItem: { trackingMode: "UNTRACKED" } },
      { inventoryTrackingMode: "MADE_TO_ORDER", inventoryItem: { trackingMode: "MADE_TO_ORDER" } },
    ] },
    { inventoryItem: { levels: { some: { available: { gte: 1 }, location: { status: "ACTIVE" } } } } },
  ];
  if (hold?.checkoutId && hold.commercialFingerprint && hold.offerReferences.length) {
    inventory.push({
      publicReference: { in: [...hold.offerReferences] },
      inventoryItem: { levels: { some: {
        reserved: { gt: 0 },
        location: { status: "ACTIVE" },
        marketplaceReservationItems: { some: {
          quantity: { gt: 0 },
          reservation: {
            checkoutId: hold.checkoutId,
            commercialFingerprint: hold.commercialFingerprint,
            status: "ACTIVE",
            expiresAt: { gt: at },
            paymentId: null,
          },
        } },
      } } },
    });
  }
  return {
    storeId,
    status: "ACTIVE",
    publicationStatus: "PUBLISHED",
    product: { primaryCategory: { OR: [
      { businessModuleId: null },
      { businessModule: { enabled: true, publicEnabled: true, archivedAt: null, kind: { in: ["MARKETPLACE", "HYBRID"] } } },
    ] } },
    currentPriceVersionId: { not: null },
    currentPriceVersion: {
      status: "ACTIVE",
      effectiveFrom: { lte: at },
      OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: at } }],
    },
    OR: inventory,
  };
}

export async function assertStoreCurrentlySellingLive(
  db: StoreLiveCheckDb,
  storeId: string,
  at = new Date(),
  code: "CHECKOUT_REVIEW_REQUIRED" | "PAYMENT_PREPARATION_BLOCKED" = "CHECKOUT_REVIEW_REQUIRED",
  hold?: AcceptedStoreInventoryHold,
): Promise<string> {
  const [store, sellerIdentity, operationalPolicy, commissionPlan, globalPolicyRevision, sellableOfferCount] =
    await Promise.all([
      db.store.findUnique({
        where: { id: storeId },
        select: {
          id: true,
          status: true,
          name: true, operatingHours: true, contactName: true, contactEmail: true, contactPhone: true,
          isQaAcceptance: true,
          commerceReadinessRevision: true,
          defaultPickupAddress: true,
          savedAddresses: { where: { type: "PICKUP" } },
          checkoutCertification: true,
        },
      }),
      db.storeSellerLegalIdentity.findFirst({
        where: {
          storeId,
          status: "APPROVED",
          effectiveFrom: { lte: at },
          OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: at } }],
        },
        select: { status: true, effectiveFrom: true, effectiveUntil: true },
        orderBy: [{ effectiveFrom: "desc" }, { id: "asc" }],
      }),
      db.storeOrderOperationalPolicy.findFirst({
        where: {
          status: "ACTIVE",
          effectiveFrom: { lte: at },
          OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: at } }],
        },
        select: { status: true, effectiveFrom: true, effectiveUntil: true },
        orderBy: [{ effectiveFrom: "desc" }, { versionNumber: "desc" }],
      }),
      getStoreCommissionReadiness(storeId, db, at),
      getGlobalCommercePolicyRevision(db as unknown as Prisma.TransactionClient),
      db.storeCatalogOffer.count({ where: sellableStoreOfferWhere(storeId, at, hold) }),
    ]);

  const pickup = store
    ? selectStorePickupAddress(store.id, store.defaultPickupAddress, store.savedAddresses)
    : null;
  const ready =
    Boolean(store) &&
    isStorePubliclyCheckoutReady({
      status: store!.status,
      name: store!.name,
      operatingHoursConfigured: Boolean(parseStoreOperatingHours(store!.operatingHours)),
      businessContactReady: hasCompleteStoreBusinessContact(store!),
      documentsCount: sellableOfferCount,
      pickup,
      certification: store!.checkoutCertification,
      hasApprovedSellerIdentity: isStoreSellerIdentityEffective(sellerIdentity, at),
      hasActiveOperationalPolicy: isStoreOperationalPolicyEffective(operationalPolicy, at),
      hasActiveCommissionPlan: commissionPlan.ready,
      storeCommerceReadinessRevision: store!.commerceReadinessRevision,
      currentGlobalPolicyRevision: globalPolicyRevision,
      isQaAcceptanceStore: Boolean((store as { isQaAcceptance?: boolean } | null)?.isQaAcceptance),
      now: at,
    });

  if (!ready || !commissionPlan.planId) {
    throw new MarketplaceCheckoutError(
      code,
      "This store is no longer live for checkout. Please refresh your cart or checkout review before paying.",
    );
  }
  return commissionPlan.planId;
}
