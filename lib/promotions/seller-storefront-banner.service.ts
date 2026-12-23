import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { PlatformError } from "@/lib/client-platform/contracts";
import { activePublicProductDocumentSql, activePublicStoreDocumentSql } from "@/lib/storefront/sql-store-publication";
import { marketplaceProductHref, marketplaceStoreHref } from "@/lib/public-marketplace/routes";
import { createProductionCatalogMediaDeliveryStorageAdapter } from "@/lib/catalog/media/catalog-media-storage-adapter";
import { CLOUDINARY_CATALOG_STORAGE_CODE, createCloudinaryCatalogWriteAdapter } from "@/lib/catalog/media/cloudinary-catalog-media-storage";
const purpose = "STORE_PROMOTIONAL_BANNER" as const;
const conflict = (message: string) => new PlatformError("SELLER_BANNER_CONFLICT", message, 409);
const missing = () => new PlatformError("SELLER_BANNER_UNAVAILABLE", "Banner or artwork is not available.", 404);
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const reference = z.string().min(1).max(128);
export const sellerBannerPlacements = ["STOREFRONT_HEADER", "AFTER_CATALOG"] as const;
export type SellerBannerPlacement = typeof sellerBannerPlacements[number];
export const sellerBannerSubmitSchema = z.object({ operationId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/), assetReference: reference, altText: z.string().trim().min(5).max(250), productReference: reference.nullable(), placement: z.enum(sellerBannerPlacements).optional(), startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }) }).strict();
export const sellerBannerActionSchema = z.object({ reference, expectedVersion: z.number().int().positive(), action: z.enum(["ACTIVATE", "PAUSE", "WITHDRAW"]) }).strict();
export const sellerBannerReviewSchema = z.object({ reference, expectedVersion: z.number().int().positive(), action: z.enum(["APPROVE", "REJECT", "WITHDRAW"]), reason: z.string().trim().min(3).max(1000) }).strict();

const safeAsset = { publicReference: true, status: true, privacyInspectionPassed: true, purpose: true, ownerStoreId: true, ownerType: true } satisfies Prisma.CatalogMediaAssetSelect;
const bannerInclude = { asset: { select: safeAsset }, store: { select: { name: true, slug: true } } } satisfies Prisma.SellerStorefrontBannerInclude;
type Banner = Prisma.SellerStorefrontBannerGetPayload<{ include: typeof bannerInclude }>;
function dto(b: Banner, now = new Date()) {
  return { reference: b.publicReference, storeName: b.store.name, assetReference: b.asset.publicReference, artworkReady: ready(b.asset, b.storeId), altText: b.altText, productReference: b.productReference, placement: b.placement, startsAt: b.startsAt.toISOString(), endsAt: b.endsAt.toISOString(), status: b.endsAt <= now && ["ACTIVE","PAUSED","APPROVED"].includes(b.status) ? "EXPIRED" : b.status, version: b.version, reviewReason: b.reviewReason };
}
function ready(asset: Prisma.CatalogMediaAssetGetPayload<{select: typeof safeAsset}>, storeId: string) {
  return asset.ownerType === "STORE" && asset.ownerStoreId === storeId && asset.purpose === purpose && asset.status === "READY" && asset.privacyInspectionPassed;
}
async function linkForProduct(tx: Prisma.TransactionClient, storeId: string, productReference: string) {
  // Product links are resolved from the store's actual public catalog, never an
  // arbitrary URL supplied by the seller.
  const p = await tx.storefrontProductDocument.findFirst({ where: { storeId, productPublicReference: productReference, status: "ACTIVE", searchable: true, product: { publicationStatus: "PUBLISHED" }, publicationSnapshot: { status: "PUBLISHED" } }, select: { productSlug: true, productPublicReference: true } });
  return p ? marketplaceProductHref(p.productSlug, p.productPublicReference) : null;
}
async function lockStore(tx: Prisma.TransactionClient, storeId: string) {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
}
export async function listSellerBanners(storeId?: string, database = prisma) {
  const rows = await database.sellerStorefrontBanner.findMany({ where: storeId ? { storeId } : {}, include: bannerInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100 });
  return rows.map(b => dto(b));
}
export async function submitSellerBanner(storeId: string, actorUserId: string, input: z.infer<typeof sellerBannerSubmitSchema>, database = prisma) {
  const at = new Date(), startsAt = new Date(input.startsAt), endsAt = new Date(input.endsAt);
  if (endsAt <= startsAt || endsAt <= at || endsAt.getTime() - startsAt.getTime() > 365 * 86400_000) throw conflict("Choose a valid future end with a banner period no longer than one year.");
  const placement = input.placement ?? "STOREFRONT_HEADER";
  // Retain the replay identity of existing header banners. Any other
  // placement is part of the immutable submitted review evidence.
  const publicReference = "sban_" + digest([storeId, input.operationId]), operationHash = digest([storeId, actorUserId, input.assetReference, input.altText, input.productReference, startsAt.toISOString(), endsAt.toISOString(), ...(placement === "STOREFRONT_HEADER" ? [] : [placement])]);
  return withSerializableRetry(() => database.$transaction(async tx => {
    await lockStore(tx, storeId);
    const prior = await tx.sellerStorefrontBanner.findUnique({ where: { publicReference }, include: bannerInclude });
    if (prior) { if (prior.operationHash !== operationHash) throw conflict("This operation was already used with different artwork."); return dto(prior); }
    const asset = await tx.catalogMediaAsset.findUnique({ where: { publicReference: input.assetReference }, select: {...safeAsset, id: true} });
    if (!asset || !ready(asset, storeId)) throw missing();
    if (input.productReference && !await linkForProduct(tx, storeId, input.productReference)) throw conflict("The destination must be a published product belonging to this store.");
    const b = await tx.sellerStorefrontBanner.create({ data: { publicReference, storeId, assetId: asset.id, altText: input.altText, productReference: input.productReference, placement, startsAt, endsAt, submittedByUserId: actorUserId, operationHash }, include: bannerInclude });
    return dto(b);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function sellerBannerAction(storeId: string, input: z.infer<typeof sellerBannerActionSchema>, database = prisma) {
  return withSerializableRetry(() => database.$transaction(async tx => {
    await lockStore(tx, storeId);
    const b = await tx.sellerStorefrontBanner.findUnique({ where: { publicReference: input.reference }, include: bannerInclude });
    if (!b || b.storeId !== storeId) throw missing();
    if (b.version !== input.expectedVersion) throw conflict("Banner changed. Refresh first.");
    const now = new Date();
    const to = input.action === "ACTIVATE" ? "ACTIVE" : input.action === "PAUSE" ? "PAUSED" : "WITHDRAWN";
    if (to === "ACTIVE") {
      if (!["APPROVED", "PAUSED"].includes(b.status) || !b.reviewedAt || b.endsAt <= now || !ready(b.asset, storeId)) throw conflict("Only reviewed, valid artwork can be activated.");
      if (b.productReference && !await linkForProduct(tx, storeId, b.productReference)) throw conflict("The linked product is no longer published.");
      const overlap = await tx.sellerStorefrontBanner.findFirst({ where: { storeId, placement: b.placement, id: { not: b.id }, status: "ACTIVE", startsAt: { lt: b.endsAt }, endsAt: { gt: b.startsAt } } });
      if (overlap) throw conflict("Another approved banner in this placement overlaps this schedule. Pause it before activating another.");
    } else if (to === "PAUSED" ? b.status !== "ACTIVE" : !["SUBMITTED","APPROVED","ACTIVE","PAUSED","REJECTED"].includes(b.status)) throw conflict("This banner action is not available.");
    return dto(await tx.sellerStorefrontBanner.update({ where: { id: b.id }, data: { status: to, version: { increment: 1 } }, include: bannerInclude }));
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function reviewSellerBanner(actorUserId: string, input: z.infer<typeof sellerBannerReviewSchema>, database = prisma) {
  return withSerializableRetry(() => database.$transaction(async tx => {
    const row = await tx.sellerStorefrontBanner.findUnique({ where: { publicReference: input.reference }, select: { storeId: true } });
    if (!row) throw missing();
    await lockStore(tx, row.storeId);
    const b = await tx.sellerStorefrontBanner.findUniqueOrThrow({ where: { publicReference: input.reference }, include: bannerInclude });
    if (b.version !== input.expectedVersion || b.submittedByUserId === actorUserId) throw conflict("Refresh the banner or assign an independent reviewer.");
    if (input.action === "WITHDRAW" ? !["APPROVED","ACTIVE","PAUSED","SUBMITTED"].includes(b.status) : b.status !== "SUBMITTED") throw conflict("This banner is no longer awaiting that review.");
    if (input.action === "APPROVE" && (!ready(b.asset, b.storeId) || b.endsAt <= new Date() || (b.productReference && !await linkForProduct(tx, b.storeId, b.productReference)))) throw conflict("Artwork, destination or schedule is no longer valid.");
    return dto(await tx.sellerStorefrontBanner.update({ where: { id: b.id }, data: { status: input.action === "APPROVE" ? "APPROVED" : input.action === "REJECT" ? "REJECTED" : "WITHDRAWN", reviewedByUserId: actorUserId, reviewedAt: new Date(), reviewReason: input.reason, version: { increment: 1 } }, include: bannerInclude }));
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

async function publicStoreId(slug: string, database: Prisma.TransactionClient) {
  const rows = await database.$queryRaw<{ storeId: string }[]>(Prisma.sql`SELECT "storeId" FROM "StorefrontStoreDocument" WHERE "slug" = ${slug} AND "publicStatus" = 'ACTIVE' AND ${activePublicStoreDocumentSql} LIMIT 1`);
  return rows[0]?.storeId ?? null;
}
export async function publicSellerBanner(slug: string, database: Prisma.TransactionClient = prisma, at = new Date(), placement: SellerBannerPlacement = "STOREFRONT_HEADER") {
  const storeId = await publicStoreId(slug, database);
  if (!storeId) return null;
  const b = await database.sellerStorefrontBanner.findFirst({ where: { storeId, placement, status: "ACTIVE", reviewedAt: { not: null }, startsAt: { lte: at }, endsAt: { gt: at } }, include: bannerInclude, orderBy: { createdAt: "desc" } });
  if (!b || !ready(b.asset, storeId)) return null;
  // Revalidate the exact destination against current public authority.
  // Seller review may happen before a store goes live; publication may not.
  const product = b.productReference ? (await database.$queryRaw<{ productSlug: string; productPublicReference: string }[]>(Prisma.sql`SELECT "productSlug", "productPublicReference" FROM "StorefrontProductDocument" WHERE "storeId" = ${storeId} AND "productPublicReference" = ${b.productReference} AND "status" = 'ACTIVE' AND "searchable" = true AND ${activePublicProductDocumentSql} LIMIT 1`))[0] : null;
  const href = b.productReference ? (product ? marketplaceProductHref(product.productSlug, product.productPublicReference) : null) : marketplaceStoreHref(slug);
  return href ? { assetReference: b.asset.publicReference, altText: b.altText, href } : null;
}
export async function publicSellerBannerMedia(assetReference: string, ownerStoreId: string, database = prisma) {
  const store = await database.store.findUnique({ where: { id: ownerStoreId }, select: { slug: true } });
  if (!store?.slug) return false;
  const banners = await Promise.all(sellerBannerPlacements.map(placement => publicSellerBanner(store.slug, database, new Date(), placement)));
  return banners.some(banner => banner?.assetReference === assetReference);
}

/** Private, checksum-verified review preview; no raw Cloudinary URL or cross-store fetch. */
export async function sellerBannerPreview(assetReference: string, storeId?: string) {
  const asset = await prisma.catalogMediaAsset.findFirst({ where: { publicReference: assetReference, ownerType: "STORE", ...(storeId ? { ownerStoreId: storeId } : { sellerStorefrontBanners: { some: {} } }), purpose, status: "READY", privacyInspectionPassed: true } });
  if (!asset?.mimeType || !["image/jpeg","image/png","image/webp"].includes(asset.mimeType) || !asset.byteSize || !asset.checksum) throw missing();
  const storage = asset.storageProvider === CLOUDINARY_CATALOG_STORAGE_CODE ? createCloudinaryCatalogWriteAdapter() : createProductionCatalogMediaDeliveryStorageAdapter();
  const result = await storage.createReadTarget({ storageKey: asset.storageKey, maximumBytes: asset.byteSize });
  if (result.byteSize !== asset.byteSize || createHash("sha256").update(result.body).digest("hex") !== asset.checksum) throw missing();
  return new Response(Buffer.from(result.body), { headers: { "Content-Type": asset.mimeType, "Cache-Control":"private, no-store", "X-Content-Type-Options":"nosniff", "Content-Security-Policy":"default-src 'none'; sandbox" } });
}
