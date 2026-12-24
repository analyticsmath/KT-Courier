import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import Link from "next/link";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedState } from "@/components/protected-v2/feedback/ProtectedState";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import {
  StoreCatalogNavigation,
  StorefrontAvailability,
} from "@/components/protected-v2/store/StoreCatalogNavigation";
import { getCurrentStoreForCatalogPage } from "@/lib/services/catalog-page.service";
import { getStoreCatalogOffer } from "@/lib/services/store-offer.service";
import { StoreOfferSubmit } from "@/components/catalog/StoreOfferSubmit";
import { StoreOfferAvailability } from "@/components/catalog/StoreOfferAvailability";
import { storeCatalogPermission } from "@/lib/catalog/catalog-auth";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { parseVolumePriceTiers } from "@/lib/catalog/volume-pricing";
import { StoreOfferEditor } from "@/components/catalog/StoreOfferEditor";
import { getStoreVatPricingContext } from "@/lib/catalog/store-vat-context";
import {
  storeOfferReviewDescription,
  storeOfferReviewLabel,
} from "@/lib/catalog/store-offer-review";
import { prisma } from "@/lib/db/prisma";

export default async function StoreOfferDetailPage({
  params,
}: {
  params: Promise<{ publicReference: string }>;
}) {
  await requireBusinessPage("/store/catalog/offers/[publicReference]");
  const { store, user } = await getCurrentStoreForCatalogPage();
  const { publicReference } = await params;
  const offer = await getStoreCatalogOffer(store.id, publicReference);
  const [submit, manage, pricing, locations, vatContext] = await Promise.all([
    storeCatalogPermission(user.id, PERMISSIONS.CATALOG_SUBMIT),
    storeCatalogPermission(user.id, PERMISSIONS.CATALOG_MANAGE),
    storeCatalogPermission(user.id, PERMISSIONS.CATALOG_PRICING_MANAGE),
    prisma.inventoryLocation.findMany({ where: { storeId: store.id, status: "ACTIVE" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    getStoreVatPricingContext(store.id),
  ]);
  const currentPrice = offer.priceVersions.find(price => price.id === offer.currentPriceVersionId);
  const replacing = offer.status === "ACTIVE" && offer.publicationStatus === "PUBLISHED" && currentPrice?.status === "ACTIVE";
  const initialPrice = replacing && offer.priceVersions[0]?.status !== "DRAFT" ? currentPrice : offer.priceVersions[0];
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        breadcrumbs={[
          { label: "Catalog", href: "/store/catalog" },
          { label: "Offers", href: "/store/catalog/offers" },
          { label: offer.storeSku },
        ]}
        title={offer.storeSku}
        description={`${offer.product.title} · ${offer.variant.title}`}
        actions={
          <Link
            className="inline-flex min-h-11 items-center rounded-[var(--eo-radius-control)] border border-[var(--eo-line-strong)] px-3 text-sm font-semibold"
            href={scopeStoreHref("/store/catalog/offers", store.id)}
          >
            Back to offers
          </Link>
        }
      />
      <StoreCatalogNavigation storeId={store.id} />
      <div className="flex flex-wrap gap-4 text-sm font-semibold">
        <Link className="underline underline-offset-4" href={scopeStoreHref(`/store/catalog/products/${offer.product.publicReference}`, store.id)}>Manage product photos and packaging</Link>
        <Link className="underline underline-offset-4" href={scopeStoreHref("/store/catalog/inventory", store.id)}>Record received stock</Link>
      </div>
      {((["DRAFT", "NEEDS_CHANGES", "PAUSED"].includes(offer.status) && manage.allowed) ||
        (pricing.allowed && (replacing || ["DRAFT", "NEEDS_CHANGES"].includes(offer.status)))) ?
        <OperationalPanel title={replacing ? "Propose a price change" : "Correct offer and draft price"}>
          {replacing && <p>Published price R {currentPrice.amount.toFixed(2)}{initialPrice?.status === "DRAFT" && " · A proposal is awaiting review. Saving again replaces that proposal."}</p>}
          <StoreOfferEditor key={`${offer.publicReference}:${offer.version}:${initialPrice?.publicReference}:${initialPrice?.status}`}
            offer={{ publicReference: offer.publicReference, version: offer.version, status: offer.status, publicationStatus: offer.publicationStatus,
              merchantTitle: offer.merchantTitle, merchantDescription: offer.merchantDescription, fulfilmentMode: offer.fulfilmentMode,
              primaryInventoryLocationId: offer.primaryInventoryLocationId }}
            locations={locations} canManage={manage.allowed} canPrice={pricing.allowed}
            initialPrice={initialPrice?.amount.toFixed(2) ?? ""}
            initialVolumeTiers={initialPrice?.volumeTiers ? parseVolumePriceTiers(initialPrice.amount.toFixed(2), initialPrice.volumeTiers) : []}
            initialEffectiveFrom={new Date().toISOString()} vatContext={vatContext} />
        </OperationalPanel> : null}
      {submit.allowed && ["DRAFT", "NEEDS_CHANGES"].includes(offer.status) && <OperationalPanel title="Offer review"><StoreOfferSubmit key={`${offer.publicReference}:${offer.version}`} reference={offer.publicReference} version={offer.version} /></OperationalPanel>}
      {manage.allowed && ["ACTIVE", "OUT_OF_STOCK", "PAUSED"].includes(offer.status) ? <OperationalPanel title="Listing availability"><StoreOfferAvailability key={`${offer.publicReference}:${offer.version}`} reference={offer.publicReference} version={offer.version} status={offer.status} /></OperationalPanel> : null}
      <div className="grid gap-5 lg:grid-cols-2">
        <OperationalPanel title="Offer record" padding="compact">
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Independent review
              </dt>
              <dd className="mt-1">
                <ProtectedStatus
                  label={storeOfferReviewLabel(
                    offer.status,
                    offer.approvedByUserId,
                  )}
                />
                <p className="mt-2 text-xs text-[var(--eo-text-secondary)]">
                  {storeOfferReviewDescription(
                    offer.status,
                    offer.publicationStatus,
                    offer.approvedByUserId,
                  )}
                </p>
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Offer state
              </dt>
              <dd className="mt-1">
                <ProtectedStatus label={offer.status.replaceAll("_", " ")} />
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Publication state
              </dt>
              <dd className="mt-1">
                <ProtectedStatus
                  label={offer.publicationStatus.replaceAll("_", " ")}
                />
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Fulfilment
              </dt>
              <dd className="mt-1">
                {offer.fulfilmentMode.replaceAll("_", " ")}
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Minimum quantity
              </dt>
              <dd className="mt-1">{offer.minimumQuantity.toString()}</dd>
            </div>
          </dl>
        </OperationalPanel>
        <OperationalPanel
          title="Price records"
          description="Amounts are versioned server records; no total is calculated here."
          padding="compact"
        >
          {offer.priceVersions.length ? (
            <ul className="space-y-3">
              {offer.priceVersions.map((price) => (
                <li
                  className="rounded-[var(--eo-radius-control)] border border-[var(--eo-line-soft)] p-3 text-sm"
                  key={price.id}
                >
                  <p className="font-semibold tabular-nums">
                    ZAR {price.amount.toFixed(2)}
                  </p>
                  <p className="mt-1 text-xs text-[var(--eo-text-muted)]">
                    {price.status.replaceAll("_", " ")} · effective{" "}
                    {new Intl.DateTimeFormat("en-ZA", {
                      dateStyle: "medium",
                    }).format(price.effectiveFrom)}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p
              className="text-sm text-[var(--eo-text-secondary)]"
              role="status"
            >
              No price version exists.
            </p>
          )}
        </OperationalPanel>
      </div>
      <OperationalPanel title="Inventory evidence" padding="compact">
        {offer.inventoryItem ? (
          <EditorialTable
            caption="Offer inventory evidence"
            mobileMode="stack"
            rows={offer.inventoryItem.levels.map((level) => ({
              id: level.id,
              level,
            }))}
            columns={[
              {
                id: "location",
                header: "Location",
                priority: "primary",
                cell: ({ level }) => level.location.name,
              },
              {
                id: "on-hand",
                header: "On hand",
                align: "end",
                priority: "secondary",
                cell: ({ level }) => level.onHand,
              },
              {
                id: "available",
                header: "Available",
                align: "end",
                priority: "secondary",
                cell: ({ level }) => level.available,
              },
            ]}
          />
        ) : (
          <ProtectedState
            kind="unavailable"
            title="No inventory item exists"
            description="The existing inventory authority has not recorded an item for this offer."
          />
        )}
      </OperationalPanel>
      <StorefrontAvailability />
    </ProtectedPageFrame>
  );
}
