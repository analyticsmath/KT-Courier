import { prisma } from "@/lib/db/prisma";
import { listCatalogPackagingPage, sellerPackageView, type PackagingDeclaration } from "@/lib/services/catalog-packaging.service";

export type PackageReviewRow = Omit<PackagingDeclaration, "actorUserId"> & {
  offer: {
    storeName: string;
    sku: string;
    version: number;
    variantReference: string;
    state: "PUBLISH_FIRST" | "CUSTOM" | "READY" | "QA" | "PICKUP";
  };
};

export async function packageReviewQueue(cursor?: string) {
  const page = await listCatalogPackagingPage(cursor);
  const offers = await prisma.storeCatalogOffer.findMany({
    where: { publicReference: { in: page.declarations.map(d => d.offerReference) } },
    select: {
      publicReference: true, version: true, status: true, publicationStatus: true, fulfilmentMode: true,
      storeSku: true, storeId: true, minimumQuantity: true,
      store: { select: { name: true, isQaAcceptance: true } },
      variant: { select: { publicReference: true } },
      modifierGroups: { select: { group: { select: { status: true, isRequired: true, minimumSelections: true } } } },
      publicationSnapshots: { where: { status: "PUBLISHED", supersededAt: null }, take: 1, select: { id: true } },
    },
  });
  const byReference = new Map(offers.map(offer => [offer.publicReference, offer]));
  const declarations: PackageReviewRow[] = [];
  for (const unit of page.declarations) {
    const offer = byReference.get(unit.offerReference);
    if (!offer || offer.storeId !== unit.storeId) continue;
    const state = offer.store.isQaAcceptance ? "QA"
      : offer.fulfilmentMode === "STORE_PICKUP" ? "PICKUP"
      : offer.status !== "ACTIVE" || offer.publicationStatus !== "PUBLISHED" || !offer.publicationSnapshots.length ? "PUBLISH_FIRST"
      : Number(offer.minimumQuantity) > 1 || offer.modifierGroups.some(({ group }) =>
        group.status === "ACTIVE" && (group.isRequired || group.minimumSelections > 0)) ? "CUSTOM" : "READY";
    declarations.push({ ...sellerPackageView(unit), storeId: unit.storeId, offer: {
      storeName: offer.store.name, sku: offer.storeSku, version: offer.version, variantReference: offer.variant.publicReference, state,
    } });
  }
  return { declarations, nextCursor: page.nextCursor };
}
