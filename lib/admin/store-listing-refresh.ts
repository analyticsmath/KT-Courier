import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { StorefrontProjectionError, StorefrontProjectionService } from "@/lib/services/storefront-projection.service";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { activePublicProductDocumentSql, readPublicStoreIds } from "@/lib/storefront/sql-store-publication";

export class ListingRefreshError extends Error {}

// Rebuild only an already published, still current offer. This never creates
// product approvals, pricing, stock, or a store checkout certificate.
export async function refreshPublishedOfferInTx(
  tx: Prisma.TransactionClient, storeId: string, offerReference: string, expectedVersion?: number,
) {
  const snapshots = await tx.catalogPublicationSnapshot.findMany({
    where: {
      status: "PUBLISHED", supersededAt: null,
      offer: {
        publicReference: offerReference, storeId, status: "ACTIVE", publicationStatus: "PUBLISHED",
        ...(expectedVersion !== undefined ? { version: expectedVersion } : {}),
        store: { status: "ACTIVE" },
      },
    },
    select: { publicReference: true },
    // Repricing appends immutable snapshots. Only the latest publication is current.
    orderBy: { versionNumber: "desc" }, take: 1,
  });
  if (snapshots.length !== 1) {
    throw new ListingRefreshError("Reload the store and check that this offer has one current approved publication.");
  }
  try {
    await new StorefrontProjectionService(tx).buildPublishedSnapshot(snapshots[0].publicReference);
  } catch (error) {
    if (!(error instanceof StorefrontProjectionError)) throw error;
    throw new ListingRefreshError(error.reason === "PRICE_VERSION_MISMATCH"
      ? "The published price differs from the current price. Review and publish the correct price first."
      : "The published product could not be restored. Review its category, media and publication details.");
  }
}

export async function refreshStoreListing(storeId: string, actorUserId: string, offerReference: string, expectedVersion: number) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
    await refreshPublishedOfferInTx(tx, storeId, offerReference, expectedVersion);
    await rebuildStorefrontStoreDocument(storeId, tx);
    const visible = (await readPublicStoreIds(tx, [storeId])).has(storeId);
    const listed = visible && (await tx.$queryRaw<{ present: boolean }[]>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1 FROM "StorefrontProductDocument"
        WHERE "storeId" = ${storeId} AND "offerPublicReference" = ${offerReference}
          AND "status" = 'ACTIVE' AND "searchable" AND ${activePublicProductDocumentSql}
      ) AS present
    `))[0]?.present === true;
    await tx.adminActivityLog.create({ data: {
      actorUserId, action: "UPDATE", entityType: "Store", entityId: storeId,
      message: "Refreshed a published offer and checked marketplace visibility",
      metadata: { offerReference, expectedVersion, visible, listed },
    } });
    return { visible, listed };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
}
