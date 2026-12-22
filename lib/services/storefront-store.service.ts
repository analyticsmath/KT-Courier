import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import { parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";
import { sellableStoreOfferWhere } from "@/lib/storefront/store-live-authority";
import { recordStoreInitialReadinessNoticeInTx, recordStoreReadinessLossInTx } from "@/lib/notifications/store-readiness-notice";
import { describeStoreCheckoutBlockers } from "@/lib/admin/store-checkout-blockers";
import { getStoreCommissionReadiness } from "@/lib/admin/store-commission-readiness";
import { prisma } from "@/lib/db/prisma";
import { Prisma } from "@prisma/client";
import { getGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
import { selectStorePickupAddress } from "@/lib/marketplace-checkout/store-pickup-selection";
import {
  isStoreOperationalPolicyEffective,
  isStorePubliclyCheckoutReady,
  isStoreSellerIdentityEffective,
} from "@/lib/storefront/store-publication-readiness";

/** Builds the privacy-minimised store read projection. Store contact/address fields are intentionally absent. */
export async function rebuildStorefrontStoreDocument(storeId: string, transaction?: Prisma.TransactionClient): Promise<void> {
  const work = async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
    const store = await tx.store.findUnique({
      where: { id: storeId },
      select: { id: true, slug: true, name: true, status: true, operatingHours: true, contactName: true, contactEmail: true, contactPhone: true, ownerUserId: true, isQaAcceptance: true, commerceReadinessRevision: true, updatedAt: true, defaultPickupAddress: true, savedAddresses: { where: { type: "PICKUP" } } },
    });
    if (!store) return;

    const now = new Date();
    const txWithOptional = tx as unknown as {
      systemSetting?: { findUnique?: unknown };
      commissionPlan?: Prisma.TransactionClient["commissionPlan"];
      subscriptionEntitlementGrant?: Prisma.TransactionClient["subscriptionEntitlementGrant"];
      storeCatalogOffer?: Prisma.TransactionClient["storeCatalogOffer"];
    };
    const [documents, storeMedia, checkoutCertification, sellerIdentity, operationalPolicy, commissionPlan, globalPolicyRevision, sellableOfferCount] = await Promise.all([
      tx.$queryRaw<Array<{ categoryPublicReference: string; fulfilmentMode: string }>>`SELECT "categoryPublicReference", "fulfilmentMode" FROM "StorefrontProductDocument" WHERE "storeId" = ${store.id} AND "status" = 'ACTIVE'`,
      tx.catalogMediaAsset?.findMany
        ? tx.catalogMediaAsset.findMany({
            where: {
              ownerType: "STORE",
              ownerStoreId: store.id,
              status: "READY",
              privacyInspectionPassed: true,
              purpose: { in: ["STORE_LOGO", "STORE_HERO", "BRAND_LOGO"] },
            },
            select: { publicReference: true, purpose: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          })
        : Promise.resolve([]),
      tx.storeCheckoutCertification.findUnique({
        where: { storeId },
        select: {
          status: true, evidenceType: true, pickupAddressId: true, pickupFingerprint: true,
          preparedByUserId: true, approvedByUserId: true, approvedAt: true,
          expiresAt: true, routeEvidenceDigest: true, checkoutEvidenceDigest: true,
          engineProofDigest: true, proofOfferReference: true, proofPriceVersionReference: true,
          proofMetadata: true, sourceCommerceReadinessRevision: true, globalPolicyRevision: true,
        },
      }),
      tx.storeSellerLegalIdentity?.findFirst
        ? tx.storeSellerLegalIdentity.findFirst({
            where: {
              storeId: store.id,
              status: "APPROVED",
              effectiveFrom: { lte: now },
              OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
            },
            orderBy: [{ effectiveFrom: "desc" }, { id: "asc" }],
            select: { status: true, effectiveFrom: true, effectiveUntil: true },
          })
        : Promise.resolve(null),
      tx.storeOrderOperationalPolicy?.findFirst
        ? tx.storeOrderOperationalPolicy.findFirst({
            where: {
              status: "ACTIVE",
              effectiveFrom: { lte: now },
              OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
            },
            orderBy: [{ effectiveFrom: "desc" }, { versionNumber: "desc" }],
            select: { status: true, effectiveFrom: true, effectiveUntil: true },
          })
        : Promise.resolve(null),
      typeof txWithOptional.commissionPlan?.findMany === "function" && typeof txWithOptional.subscriptionEntitlementGrant?.findFirst === "function"
        ? getStoreCommissionReadiness(store.id, tx, now)
        : Promise.resolve(null),
      typeof txWithOptional.systemSetting?.findUnique === "function"
        ? getGlobalCommercePolicyRevision(tx)
        : Promise.resolve(0),
      typeof txWithOptional.storeCatalogOffer?.count === "function"
        ? txWithOptional.storeCatalogOffer.count({ where: sellableStoreOfferWhere(store.id, now) })
        : Promise.resolve(null),
    ]);

    const logoAsset = storeMedia.find((m) => m.purpose === "STORE_LOGO") ?? storeMedia.find((m) => m.purpose === "BRAND_LOGO");
    const heroAsset = storeMedia.find((m) => m.purpose === "STORE_HERO");

    const pickup = selectStorePickupAddress(store.id, store.defaultPickupAddress, store.savedAddresses);
    const effectiveDocumentsCount =
      sellableOfferCount === null ? documents.length : Math.min(documents.length, sellableOfferCount);
    const readiness = {
      status: store.status,
      name: store.name,
      operatingHoursConfigured: Boolean(parseStoreOperatingHours(store.operatingHours)),
      businessContactReady: hasCompleteStoreBusinessContact(store),
      documentsCount: effectiveDocumentsCount,
      pickup,
      certification: checkoutCertification,
      hasApprovedSellerIdentity: isStoreSellerIdentityEffective(sellerIdentity, now),
      hasActiveOperationalPolicy: isStoreOperationalPolicyEffective(operationalPolicy, now),
      hasActiveCommissionPlan: commissionPlan?.ready === true,
      storeCommerceReadinessRevision: store.commerceReadinessRevision ?? 0,
      currentGlobalPolicyRevision: globalPolicyRevision,
      isQaAcceptanceStore: Boolean((store as { isQaAcceptance?: boolean }).isQaAcceptance),
      now,
    };
    const active = isStorePubliclyCheckoutReady(readiness);
    // Store-row lock above makes notices atomic with publication. Initial
    // incomplete setup is deduplicated per owner/store; later live-to-ineligible
    // transitions use their distinct projection versions.
    const previous = !active && !store.isQaAcceptance
      ? await tx.storefrontStoreDocument.findUnique({ where: { storeId }, select: { publicStatus: true, projectionVersion: true } })
      : null;
    await tx.storefrontStoreDocument.upsert({
      where: { storeId },
      create: {
        storeId,
        storePublicReference: store.slug,
        slug: store.slug,
        name: store.name,
        logoMediaReference: logoAsset?.publicReference ?? null,
        heroMediaReference: heroAsset?.publicReference ?? null,
        publicCategoryCodes: [...new Set(documents.map((document) => document.categoryPublicReference))].sort(),
        fulfilmentModes: [...new Set(documents.map((document) => document.fulfilmentMode))].sort(),
        serviceAreaReferences: [],
        publicStatus: active ? "ACTIVE" : "INELIGIBLE",
        publishedOfferCount: documents.length,
        projectionVersion: 1,
        sourceUpdatedAt: store.updatedAt,
        indexedAt: new Date(),
      },
      update: {
        name: store.name,
        logoMediaReference: logoAsset?.publicReference ?? null,
        heroMediaReference: heroAsset?.publicReference ?? null,
        publicCategoryCodes: [...new Set(documents.map((document) => document.categoryPublicReference))].sort(),
        fulfilmentModes: [...new Set(documents.map((document) => document.fulfilmentMode))].sort(),
        serviceAreaReferences: [],
        publicStatus: active ? "ACTIVE" : "INELIGIBLE",
        publishedOfferCount: documents.length,
        sourceUpdatedAt: store.updatedAt,
        indexedAt: new Date(),
        projectionVersion: { increment: 1 },
      },
    });
    if (previous?.publicStatus === "ACTIVE") {
      await recordStoreReadinessLossInTx(tx, {
        storeId, ownerUserId: store.ownerUserId,
        projectionVersion: previous.projectionVersion + 1,
        reasons: describeStoreCheckoutBlockers({ ...readiness, publishedOfferCount: effectiveDocumentsCount }),
      });
    } else if (!active && !store.isQaAcceptance && store.status === "ACTIVE" && store.ownerUserId && !checkoutCertification) {
      await recordStoreInitialReadinessNoticeInTx(tx, {
        storeId, ownerUserId: store.ownerUserId, projectionVersion: (previous?.projectionVersion ?? 0) + 1,
        reasons: describeStoreCheckoutBlockers({ ...readiness, publishedOfferCount: effectiveDocumentsCount }),
      });
    }
  };
  if (transaction) await work(transaction);
  else await prisma.$transaction(work);
}

