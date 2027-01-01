import { matchesReviewedUnit, pickEffectiveActivePackageVersion } from "@/lib/marketplace-checkout/effective-packaging";
import { listTrustedPackageVersionsSafely } from "@/lib/marketplace-checkout/parcel-configuration.service";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { StoreCatalogDraftSetup } from "@/components/catalog/StoreCatalogDraftSetup";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import Link from "next/link";
import Image from "next/image";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import {
  StoreCatalogNavigation,
  StorefrontAvailability,
} from "@/components/protected-v2/store/StoreCatalogNavigation";
import { getCurrentStoreForCatalogPage } from "@/lib/services/catalog-page.service";
import { getStoreCatalogProduct } from "@/lib/services/catalog-product.service";
import { listCatalogPackagingForOffers, sellerPackageView } from "@/lib/services/catalog-packaging.service";
import { publicParcelProfiles } from "@/lib/commercial/parcel-profiles";
import { StorePackagingManager } from "@/components/catalog/StorePackagingManager";
import { StoreCatalogProductActions } from "@/components/catalog/StoreCatalogProductActions";
import { requireStoreCatalogPermission } from "@/lib/catalog/catalog-auth";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

export default async function StoreCatalogProductDetailPage({
  params, searchParams,
}: {
  searchParams?: Promise<{ packageOffer?: string | string[] }>;
  params: Promise<{ publicReference: string }>;
}) {
  await requireBusinessPage("/store/catalog/products/[publicReference]");
  const { store } = await getCurrentStoreForCatalogPage();
  const { publicReference } = await params;
  const product = await getStoreCatalogProduct(store.id, publicReference);
  const target = (await searchParams)?.packageOffer;
  const preferredOffer = typeof target === "string" ? target : undefined;
  const deliveryOffers = product.offers.filter(offer => offer.fulfilmentMode !== "STORE_PICKUP" && offer.status !== "ARCHIVED");
  const editable = product.scope === "STORE_PRIVATE" && product.sourceStoreId === store.id && ["DRAFT", "NEEDS_CHANGES"].includes(product.status);
  const offerOnly = product.scope === "STORE_PRIVATE" && product.sourceStoreId === store.id &&
    ["SUBMITTED", "APPROVED", "ACTIVE"].includes(product.status) && product.offers.length === 0;
  const draftOffers = product.offers.filter(offer => ["DRAFT", "NEEDS_CHANGES"].includes(offer.status));
  const pricedOffers = draftOffers.flatMap(offer => {
    const price = offer.priceVersions[0];
    if (!price || !["DRAFT", "SCHEDULED", "ACTIVE"].includes(price.status)) return [];
    return [{ publicReference: offer.publicReference, version: offer.version, sku: offer.storeSku,
      priceReference: price.publicReference, price: "R " + price.amount.toFixed(2) }];
  });
  const [manageAccess, submitAccess] = await Promise.all([
    requireStoreCatalogPermission(PERMISSIONS.CATALOG_MANAGE),
    editable ? requireStoreCatalogPermission(PERMISSIONS.CATALOG_SUBMIT) : Promise.resolve(null),
  ]);
  const canManage = manageAccess !== null && !("response" in manageAccess);
  const [packaging, packageLimits] = canManage && deliveryOffers.length ? await Promise.all([
    listCatalogPackagingForOffers(store.id, deliveryOffers.map(offer => offer.publicReference)),
    publicParcelProfiles(),
  ]) : [[], []];
  const activePackaging = packaging.length && deliveryOffers.some(o => o.status === "ACTIVE" && o.publicationStatus === "PUBLISHED")
    ? pickEffectiveActivePackageVersion((await listTrustedPackageVersionsSafely()).versions, new Date()) : null;
  const approvedRevisions = packaging.flatMap(unit => {
    const offer = deliveryOffers.find(item => item.publicReference === unit.offerReference);
    const variant = product.variants.find(item => item.id === offer?.variantId);
    return offer && offer.status === "ACTIVE" && offer.publicationStatus === "PUBLISHED" && variant &&
      matchesReviewedUnit(activePackaging, unit, offer.version, variant.publicReference) ? [unit.revision] : [];
  });
  const canSubmit = submitAccess !== null && !("response" in submitAccess);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        breadcrumbs={[
          { label: "Catalog", href: "/store/catalog" },
          { label: "Products", href: "/store/catalog/products" },
          { label: product.title },
        ]}
        title={product.title}
        description={product.publicReference}
        actions={
          <Link
            className="inline-flex min-h-11 items-center rounded-[var(--eo-radius-control)] border border-[var(--eo-line-strong)] px-3 text-sm font-semibold"
            href={scopeStoreHref("/store/catalog/products", store.id)}
          >
            Back to products
          </Link>
        }
      />
      <StoreCatalogNavigation storeId={store.id} />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <OperationalPanel
          title="Product identity"
          description="Category, brand and ownership details saved for this product."
          padding="compact"
        >
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Category
              </dt>
              <dd className="mt-1">{product.primaryCategory.path}</dd>
            </div>
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Brand
              </dt>
              <dd className="mt-1">{product.brand?.name ?? "Unbranded"}</dd>
            </div>
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Visibility scope
              </dt>
              <dd className="mt-1">{product.scope === "STORE_PRIVATE" ? "Owned by this store" : "Shared catalog product"}</dd>
            </div>
          </dl>
        </OperationalPanel>
        <OperationalPanel title="Catalog state" padding="compact">
          <div className="grid gap-2">
            <p className="text-xs font-semibold">Product</p><ProtectedStatus label={product.status.replaceAll("_", " ")} />
            <p className="text-xs font-semibold">Review</p>
            <ProtectedStatus
              label={product.moderationStatus.replaceAll("_", " ")}
            />
            <p className="text-xs font-semibold">Publication</p><ProtectedStatus
              label={product.publicationStatus.replaceAll("_", " ")}
            />
          </div>
        </OperationalPanel>
      </div>
      {product.scope === "STORE_PRIVATE" && product.media.length > 0 ? <OperationalPanel title="Saved product photos" description="Images already saved to this product. New selections are added separately below."><ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{product.media.map(item => <li key={item.id} className="space-y-2 rounded-lg border p-3">{item.asset.status === "READY" ? <Image src={scopeStoreHref(`/api/store/catalog/media/${encodeURIComponent(item.asset.publicReference)}/content`, store.id)} alt={item.altText} width={240} height={180} unoptimized className="h-40 w-full rounded-md object-contain" /> : <p className="text-sm">Image unavailable: {item.asset.status.toLowerCase().replaceAll("_", " ")}</p>}<p className="text-sm">{item.role === "PRIMARY" ? "Primary photo" : "Gallery photo"} · {item.altText}</p></li>)}</ul></OperationalPanel> : null}
      {editable && (canManage || canSubmit) ? <OperationalPanel title="Update product draft" description="Save text changes, then submit the saved product for catalog review.">
        <StoreCatalogProductActions key={`${product.publicReference}:${product.version}`} product={{ publicReference: product.publicReference, version: product.version, title: product.title, description: product.description }} canManage={canManage} canSubmit={canSubmit}
          offers={pricedOffers.length === draftOffers.length && pricedOffers.length <= 50 ? pricedOffers : []} />
        {canSubmit && draftOffers.length > pricedOffers.length && <p className="mt-2 text-sm">Save a price for each draft offer below to submit everything together.</p>}
      </OperationalPanel> : null}
      {(editable || offerOnly) && canManage ? <OperationalPanel title={offerOnly ? "Add a selling price and stock" : "Complete product draft"}
        description={offerOnly ? "Your product is saved. Create its first offer without resubmitting the product." : "Add photos and prepare a store offer for an imported or existing private draft."}>
        <StoreCatalogDraftSetup offerOnly={offerOnly} storeId={store.id} key={`${product.publicReference}:${product.version}`} product={{ id: product.id, publicReference: product.publicReference, version: product.version, variants: product.variants.filter(variant => variant.status !== "ARCHIVED").map(variant => ({ id: variant.id, title: variant.title })), nextMediaOrder: Math.max(-1, ...product.media.map(item => item.displayOrder)) + 1, attachedMediaReferences: product.media.map(item => item.asset.publicReference) }} hasPrimary={product.media.some(item => item.role === "PRIMARY")} canCreateOffer={!product.offers.length} /></OperationalPanel> : null}
      {product.offers.length > 0 && <OperationalPanel title="Store offers" description={draftOffers.length && !editable ? "The product and its offers have separate reviews. Open each draft offer to finish submission." : undefined}><ul className="space-y-2">{product.offers.map(offer => <li key={offer.publicReference}><Link className="underline" href={scopeStoreHref(`/store/catalog/offers/${offer.publicReference}`, store.id)}>{offer.storeSku} — {["DRAFT", "NEEDS_CHANGES"].includes(offer.status) ? "Review and submit offer" : "Manage price and listing"}</Link></li>)}</ul></OperationalPanel>}
      <OperationalPanel
        title="Variants"
        description="Sizes, colours or other versions sold for this product."
        padding="compact"
      >
        <EditorialTable
          caption="Product variants"
          mobileMode="stack"
          rows={product.variants.map((variant) => ({
            id: variant.id,
            variant,
          }))}
          columns={[
            {
              id: "variant",
              header: "Variant",
              priority: "primary",
              cell: ({ variant }) => variant.title,
            },
            {
              id: "gtin",
              header: "GTIN",
              priority: "secondary",
              cell: ({ variant }) => variant.gtin ?? "Not provided",
            },
            {
              id: "state",
              header: "State",
              priority: "secondary",
              cell: ({ variant }) => (
                <ProtectedStatus label={variant.status.replaceAll("_", " ")} />
              ),
            },
          ]}
        />
      </OperationalPanel>
      {canManage && deliveryOffers.length > 0 && <div id="delivery-packaging" className="scroll-mt-24">
        <OperationalPanel title="Delivery packaging" description="Save one set of measurements per delivery offer.">
          <StorePackagingManager key={store.id + ":" + publicReference + ":" + preferredOffer} preferredOffer={preferredOffer}
            initial={packaging.map(sellerPackageView)} approvedRevisions={approvedRevisions}
            limits={packageLimits} offers={deliveryOffers.map(offer => ({ publicReference: offer.publicReference, storeSku: offer.storeSku, published: offer.status === "ACTIVE" && offer.publicationStatus === "PUBLISHED" }))} />
        </OperationalPanel>
      </div>}
      <StorefrontAvailability />
    </ProtectedPageFrame>
  );
}
