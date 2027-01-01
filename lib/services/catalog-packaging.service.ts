import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { CatalogPackagingSchema, type CatalogPackaging } from "@/lib/validation/catalog-packaging";
import { publicParcelProfiles } from "@/lib/commercial/parcel-profiles";
import { packageFitsLimits } from "@/lib/catalog/package-fit";
import { CatalogConflictError, CatalogOwnershipError, CatalogPolicyError } from "@/lib/catalog/errors";
import { isApprovedCertProofOffer, syncStoreReadinessAfterCatalogOfferChange } from "@/lib/admin/store-readiness-sync";
import { PACKAGING_PREFIX, PACKAGE_HOLD_PREFIX } from "@/lib/catalog/packaging-keys";
export { PACKAGING_PREFIX };
export type PackagingDeclaration = CatalogPackaging & { source?: "SUPER_ADMIN"; offerReference: string; storeId: string; actorUserId: string; revision: string; submittedAt: string };
export function sellerPackageView(unit: PackagingDeclaration) {
  const { offerReference, revision, source, submittedAt, lengthCm, widthCm, heightCm, weightKg, description } = unit;
  return { offerReference, revision, source, submittedAt, lengthCm, widthCm, heightCm, weightKg, description };
}

/** Resolve the exact current vendor submission rather than searching the most
 * recent page. The caller must separately authorise commercial approval. */
export async function findCatalogPackagingDeclaration(offerReference: string, revision: string, db: Pick<Prisma.TransactionClient, "systemSetting"> = prisma): Promise<PackagingDeclaration | null> {
  const row = await db.systemSetting.findUnique({ where: { key: PACKAGING_PREFIX + offerReference } });
  const source = row?.value as Partial<PackagingDeclaration> | null | undefined;
  if (!source || source.offerReference !== offerReference || source.revision !== revision ||
    typeof source.storeId !== "string" || !source.storeId ||
    typeof source.actorUserId !== "string" || !source.actorUserId ||
    typeof source.submittedAt !== "string" || Number.isNaN(Date.parse(source.submittedAt))) return null;
  const measurements = CatalogPackagingSchema.safeParse({
    lengthCm: source.lengthCm, widthCm: source.widthCm, heightCm: source.heightCm,
    weightKg: source.weightKg, description: source.description,
  });
  return measurements.success
    ? { ...measurements.data, ...(source.source === "SUPER_ADMIN" ? { source: source.source } : {}), offerReference, storeId: source.storeId, actorUserId: source.actorUserId, revision, submittedAt: source.submittedAt }
    : null;
}

/** Resolve and validate current seller declarations for the offers shown in a
 * vendor onboarding projection without loading unrelated stores' settings. */
export async function listCatalogPackagingForOffers(storeId: string, offerReferences: readonly string[]) {
  if (offerReferences.length === 0) return [] as PackagingDeclaration[];
  const references = new Set(offerReferences);
  const rows = await prisma.systemSetting.findMany({
    where: { key: { in: offerReferences.map((reference) => PACKAGING_PREFIX + reference) } },
    select: { key: true, value: true },
  });
  const declarations: PackagingDeclaration[] = [];
  for (const row of rows) {
    const source = row.value as Partial<PackagingDeclaration> | null;
    if (
      !source ||
      typeof source.offerReference !== "string" ||
      !references.has(source.offerReference) ||
      row.key !== PACKAGING_PREFIX + source.offerReference ||
      source.storeId !== storeId ||
      typeof source.actorUserId !== "string" ||
      !source.actorUserId ||
      typeof source.revision !== "string" ||
      !source.revision ||
      typeof source.submittedAt !== "string" ||
      Number.isNaN(Date.parse(source.submittedAt))
    ) continue;
    const measurements = CatalogPackagingSchema.safeParse({
      lengthCm: source.lengthCm,
      widthCm: source.widthCm,
      heightCm: source.heightCm,
      weightKg: source.weightKg,
      description: source.description,
    });
    if (measurements.success) {
      declarations.push({
        ...measurements.data,
        ...(source.source === "SUPER_ADMIN" ? { source: source.source } : {}),
        offerReference: source.offerReference,
        storeId,
        actorUserId: source.actorUserId,
        revision: source.revision,
        submittedAt: source.submittedAt,
      });
    }
  }
  return declarations;
}

export async function saveCatalogPackaging(storeId: string, actorUserId: string, offerReference: string, raw: CatalogPackaging, transaction?: Prisma.TransactionClient, expectedRevision?: string | null) {
  const input = CatalogPackagingSchema.parse(raw);
  const limits = await publicParcelProfiles();
  if (limits.length && !packageFitsLimits(input, limits)) throw new CatalogPolicyError("PACKAGE_LIMIT_EXCEEDED", "This packed unit exceeds the active courier size or weight limits. Split or repack the product before submitting it for delivery.");
  const save = async (tx: Prisma.TransactionClient) => {
    const offer = await tx.storeCatalogOffer.findFirst({ where: { publicReference: offerReference, storeId }, select: { id: true } });
    if (!offer) throw new CatalogOwnershipError();
    let replacedRevision: string | undefined;
    if (expectedRevision !== undefined) {
      // Lock even when there is no setting yet. A seller may have had the
      // form open while an administrator measured and activated the unit.
      await tx.$queryRaw`SELECT id FROM "StoreCatalogOffer" WHERE id = ${offer.id} FOR UPDATE`;
      const row = await tx.systemSetting.findUnique({ where: { key: PACKAGING_PREFIX + offerReference } });
      const revision = (row?.value as Partial<PackagingDeclaration> | null)?.revision;
      replacedRevision = revision;
      const current = revision && await findCatalogPackagingDeclaration(offerReference, revision, tx);
      if (current && current.storeId === storeId &&
        current.lengthCm === input.lengthCm && current.widthCm === input.widthCm &&
        current.heightCm === input.heightCm && current.weightKg === input.weightKg &&
        current.description === input.description) return current;
      if (row && (!current || current.storeId !== storeId || revision !== expectedRevision) ||
        !row && expectedRevision !== null) {
        throw new CatalogConflictError("PACKAGE_CHANGED", "These measurements changed. Reload the product to check the latest package before editing.");
      }
    }
    const value: PackagingDeclaration = { ...input, offerReference, storeId, actorUserId, revision: randomUUID(), submittedAt: new Date().toISOString() };
    const data = { label: "Vendor measured delivery package", type: "JSON" as const, value: value as unknown as Prisma.InputJsonValue };
    await tx.systemSetting.upsert({ where: { key: PACKAGING_PREFIX + offerReference }, create: { key: PACKAGING_PREFIX + offerReference, ...data }, update: data });
    await tx.adminActivityLog.create({ data: { actorUserId, action: "UPDATE", entityType: "VendorCatalogPackaging", entityId: offer.id, message: "Vendor submitted packaged dimensions and weight for operational review.", metadata: { offerReference, storeId, revision: value.revision } } });
    if (typeof (tx as unknown as { store?: { update?: unknown } }).store?.update === "function") {
      const offerState = await tx.storeCatalogOffer.findFirst({
        where: { id: offer.id },
        select: { status: true, publicationStatus: true },
      });
      if (
        offerState &&
        (offerState.status === "ACTIVE" ||
          offerState.publicationStatus === "PUBLISHED" ||
          (await isApprovedCertProofOffer(tx, storeId, offerReference)))
      ) {
        if (replacedRevision && offerState.publicationStatus === "PUBLISHED") {
          const { listTrustedPackageVersionsSafely, pickEffectiveActivePackageVersion } =
            await import("@/lib/marketplace-checkout/parcel-configuration.service");
          const active = pickEffectiveActivePackageVersion((await listTrustedPackageVersionsSafely(tx)).versions, new Date());
          if (active?.packages.some(p => p.storeId === storeId && p.offerReference === offerReference &&
              !p.modifiers.length && p.authorityReference === PACKAGING_PREFIX + offerReference + ":" + replacedRevision)) {
            const key = PACKAGE_HOLD_PREFIX + offerReference;
            const hold = { storeId, removedRevision: replacedRevision };
            await tx.systemSetting.upsert({ where: { key }, update: { value: hold },
              create: { key, label: "Awaiting replacement packaging", type: "JSON", value: hold } });
          }
        }
        await syncStoreReadinessAfterCatalogOfferChange(tx, storeId, [offerReference]);
      }
    }
    return value;
  };
  return transaction ? save(transaction) : prisma.$transaction(save);
}

/** A bounded, stable admin listing; older submissions remain retrievable. */
export async function listCatalogPackagingPage(cursor?: string) {
  const pageSize = 100;
  const rows = await prisma.systemSetting.findMany({
    where: { key: { startsWith: PACKAGING_PREFIX } },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: pageSize + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  return {
    declarations: rows.slice(0, pageSize).map(row => row.value as unknown as PackagingDeclaration),
    nextCursor: rows.length > pageSize ? rows[pageSize - 1]!.id : null,
  };
}
export async function listStorePackagingPage(storeId: string, after?: string) {
  const size = 100;
  // Use the seller's own offer keys for pagination. The cursor is a range,
  // never a lookup of a setting outside this workspace.
  const rows = await prisma.systemSetting.findMany({
    where: {
      key: { startsWith: PACKAGING_PREFIX, ...(after ? { gt: PACKAGING_PREFIX + after } : {}) },
      value: { path: ["storeId"], equals: storeId },
    },
    select: { key: true }, orderBy: { key: "asc" }, take: size + 1,
  });
  const refs = rows.slice(0, size).map(row => row.key.slice(PACKAGING_PREFIX.length));
  return {
    declarations: (await listCatalogPackagingForOffers(storeId, refs)).map(sellerPackageView),
    nextCursor: rows.length > size ? refs[size - 1] : null,
  };
}
