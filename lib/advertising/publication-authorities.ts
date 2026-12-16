import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

type PublicationDb = Pick<Prisma.TransactionClient, "catalogMediaAsset" | "storefrontStoreDocument" | "storefrontProductDocument">;

/** Read the real publication and media authorities, never a caller-supplied
 * image URL or an unapproved private upload. */
export function createAdvertisingPublicationAuthorities(db: PublicationDb = prisma) {
  return Object.freeze({
    mediaAdapter: {
      findReadyStoreMedia(storeId: string, publicReference: string) {
        return db.catalogMediaAsset.findFirst({
          where: { publicReference, ownerType: "STORE", ownerStoreId: storeId, status: "READY", privacyInspectionPassed: true, archivedAt: null },
          select: { publicReference: true, purpose: true, mimeType: true },
        });
      },
    },
    storefrontAdapter: {
      findPublicStore(storeId: string, now = new Date()) {
        return db.storefrontStoreDocument.findFirst({
          where: {
            storeId, publicStatus: "ACTIVE", publishedOfferCount: { gt: 0 },
            store: { status: "ACTIVE", isQaAcceptance: false, checkoutCertification: { is: { status: "APPROVED", expiresAt: { gt: now }, approvedAt: { not: null } } } },
          },
          select: { storeId: true, storePublicReference: true, slug: true, name: true, logoMediaReference: true, heroMediaReference: true },
        });
      },
      findPublicOffer(storeId: string, offerPublicReference: string) {
        return db.storefrontProductDocument.findFirst({
          where: { storeId, offerPublicReference, status: "ACTIVE", searchable: true, currency: "ZAR", availabilityState: { notIn: ["OUT_OF_STOCK", "NOT_AVAILABLE_IN_AREA"] }, store: { status: "ACTIVE", isQaAcceptance: false } },
          select: { productId: true, productPublicReference: true, productSlug: true, offerPublicReference: true, publicationVersion: true, title: true, priceAmount: true, primaryMediaPublicReference: true },
        });
      },
    },
  });
}
