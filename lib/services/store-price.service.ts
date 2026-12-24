import { prisma } from "@/lib/db/prisma";
import { parseVolumePriceTiers, type VolumePriceTier } from "@/lib/catalog/volume-pricing";
import { type Prisma } from "@prisma/client";
import { assertExactZarPrice, assertPricePeriod } from "@/lib/catalog/catalog-price-policy";
import { catalogPublicReference } from "@/lib/catalog/catalog-normalization";
import { assertCatalogProductionActivationAllowed } from "@/lib/catalog/catalog-production-lock";
import { CatalogConflictError, CatalogNotFoundError, CatalogOwnershipError } from "@/lib/catalog/errors";
import { recordCatalogEvidence, withCatalogTransaction } from "@/lib/services/catalog-service-support";
import { isApprovedCertProofOffer, syncStoreReadinessAfterCatalogOfferChange } from "@/lib/admin/store-readiness-sync";

export async function createStoreOfferPriceVersion(storeId: string, actorUserId: string, input: {
  offerPublicReference: string;
  amount: string;
  currency: "ZAR";
  priceIncludesTax: boolean;
  effectiveFrom: string;
  effectiveUntil?: string | null;
  reasonCode?: string;
  volumeTiers?: VolumePriceTier[];
  offerVersion: number;
  operationId: string;
}, transaction?: Prisma.TransactionClient) {
  const database = transaction ?? prisma;
  assertExactZarPrice(input);
  const volumeTiers=parseVolumePriceTiers(input.amount,input.volumeTiers??[]);
  const offer = await database.storeCatalogOffer.findFirst({ where: { publicReference: input.offerPublicReference, storeId }, include: { priceVersions: true } });
  if (!offer) {
    const exists = await database.storeCatalogOffer.findUnique({ where: { publicReference: input.offerPublicReference }, select: { storeId: true } });
    if (exists && exists.storeId !== storeId) throw new CatalogOwnershipError();
    throw new CatalogNotFoundError("Store catalog offer was not found.");
  }
  const effectiveFrom = new Date(input.effectiveFrom);
  const effectiveUntil = input.effectiveUntil ? new Date(input.effectiveUntil) : null;
  // A draft does not change what customers pay. A published offer may
  // propose a successor to its current price, never to a scheduled price.
  const replacing = offer.status === "ACTIVE" && offer.publicationStatus === "PUBLISHED"
    && offer.priceVersions.some(price => price.id === offer.currentPriceVersionId && price.status === "ACTIVE");
  assertPricePeriod({ effectiveFrom, effectiveUntil }, offer.priceVersions.filter(price =>
    price.status === "SCHEDULED" || (price.status === "ACTIVE" && (!replacing || price.id !== offer.currentPriceVersionId))));

  const nextNumber = Math.max(0, ...offer.priceVersions.map((price) => price.versionNumber)) + 1;
  const publicReference = catalogPublicReference("CPR");
  return withCatalogTransaction(transaction, async (tx) => {
    // Keep the published packaging revision valid while a price is pending.
    // Price version allocation still serializes on the selected offer.
    const current = await tx.storeCatalogOffer.updateMany({
      where: { id: offer.id, storeId, version: input.offerVersion, currentPriceVersionId: offer.currentPriceVersionId },
      data: { version: { increment: replacing ? 0 : 1 } },
    });
    if (current.count !== 1) throw new CatalogConflictError("CATALOG_VERSION_CONFLICT", "Offer changed; reload before adding a price.");
    const price = await tx.storeOfferPriceVersion.create({ data: { publicReference, offerId: offer.id, versionNumber: nextNumber, amount: input.amount, currency: "ZAR", priceIncludesTax: input.priceIncludesTax, effectiveFrom, effectiveUntil, status: "DRAFT", reasonCode: input.reasonCode, volumeTiers, createdByUserId: actorUserId } });
    await recordCatalogEvidence(tx, { aggregateType: "PRICE", aggregateReference: publicReference, aggregateVersion: nextNumber, action: "DRAFT_CREATED", eventType: "OFFER_UPDATED", actorUserId, safeMetadata: { offerReference: offer.publicReference, currency: "ZAR", includesTax: input.priceIncludesTax }, operation: { operationId: input.operationId, storeId, request: input } });
    return price;
  });
}

export async function activateStoreOfferPriceVersion(priceId: string, actorUserId: string, testApproval?: { approved: true }) {
  assertCatalogProductionActivationAllowed("PRICE", testApproval);
  const price = await prisma.storeOfferPriceVersion.findUnique({ where: { id: priceId } });
  if (!price) throw new CatalogNotFoundError("Store offer price was not found.");
  return prisma.$transaction(async (tx) => {
    await tx.storeOfferPriceVersion.updateMany({ where: { offerId: price.offerId, status: "ACTIVE" }, data: { status: "RETIRED", retiredAt: new Date() } });
    const activated = await tx.storeOfferPriceVersion.update({ where: { id: price.id }, data: { status: "ACTIVE", activatedByUserId: actorUserId, activatedAt: new Date() } });
    const previousOffer = await tx.storeCatalogOffer.findUniqueOrThrow({
      where: { id: price.offerId },
      select: { storeId: true, publicReference: true, status: true, publicationStatus: true },
    });
    await tx.storeCatalogOffer.update({ where: { id: price.offerId }, data: { currentPriceVersionId: price.id, version: { increment: 1 } } });
    if (
      previousOffer.status === "ACTIVE" ||
      previousOffer.publicationStatus === "PUBLISHED" ||
      (await isApprovedCertProofOffer(tx, previousOffer.storeId, previousOffer.publicReference))
    ) {
      await syncStoreReadinessAfterCatalogOfferChange(tx, previousOffer.storeId, [previousOffer.publicReference]);
    }
    await recordCatalogEvidence(tx, { aggregateType: "PRICE", aggregateReference: price.publicReference, aggregateVersion: price.versionNumber, action: "ACTIVATED", eventType: "PRICE_ACTIVATED", actorUserId });
    return activated;
  });
}
