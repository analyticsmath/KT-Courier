import type { Metadata } from "next";
import { StoreHero, CommerceResultsLayout } from "@/components/public-v2/commerce";
import styles from "@/components/public-v2/commerce/commerce.module.css";
import { marketplaceHref, marketplaceSlug, marketplaceStoreHref, marketplaceStoresHref } from "@/lib/public-marketplace/routes";
import { getStorefrontStore } from "@/lib/services/storefront-catalog.service";
import { parseMarketplaceSearchParams, type MarketplaceSearchParams } from "@/lib/public-marketplace/search-params";
import { storefrontFilterHasCrawlRisk } from "@/lib/storefront/search/storefront-filter-url";
import { publicStorefrontPageExposureAllowed } from "@/lib/storefront/storefront-page-access";
import { PostgresStorefrontSearchAdapter } from "@/lib/storefront/search/storefront-search-adapter";
import { StorefrontSearchService } from "@/lib/storefront/search/storefront-search.service";
import { publicSellerBanner } from "@/lib/promotions/seller-storefront-banner.service";
import { notFound } from "next/navigation";

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ storeSlug: string }>;
  searchParams: Promise<MarketplaceSearchParams>;
}): Promise<Metadata> {
  if (!publicStorefrontPageExposureAllowed()) return { robots: { index: false, follow: true } };
  const storeSlug = marketplaceSlug((await params).storeSlug);
  if (!storeSlug) return {};
  const store = await getStorefrontStore(storeSlug, { includeProducts: false });
  const filters = parseMarketplaceSearchParams(await searchParams);
  const canonical = store ? marketplaceStoreHref(store.slug) : null;
  return store
    ? {
        title: `${store.name} | Storefront`,
        description: store.description,
        alternates: canonical ? { canonical } : undefined,
        ...(store.heroMediaReference
          ? { openGraph: { images: [{ url: `/api/catalog/media/${store.heroMediaReference}`, alt: store.name }] } }
          : {}),
        ...(storefrontFilterHasCrawlRisk(filters) ? { robots: { index: false, follow: true } } : {}),
      }
    : {};
}

export default async function StorePage({
  params,
  searchParams,
}: {
  params: Promise<{ storeSlug: string }>;
  searchParams: Promise<MarketplaceSearchParams>;
}) {
  const storeSlug = marketplaceSlug((await params).storeSlug);
  if (!storeSlug) notFound();
  const store = await getStorefrontStore(storeSlug, { includeProducts: false });
  if (!store) notFound();
  const [banner, afterCatalogueBanner] = await Promise.all([publicSellerBanner(store.slug), publicSellerBanner(store.slug, undefined, undefined, "AFTER_CATALOG")]);
  const requested = parseMarketplaceSearchParams(await searchParams);
  const filters = { ...requested, store: store.slug };
  const result = await new StorefrontSearchService(new PostgresStorefrontSearchAdapter()).search(filters);

  return (
    <main className={styles.commerceRoot} id="storefront-content">
      {/* Branded Store Hero */}
      <StoreHero store={store} />
      {banner && <StorePromotionBanner banner={banner} />}

      {/* Scoped Store Catalog Results */}
      <CommerceResultsLayout
        breadcrumbs={[
          { label: "Shop", href: marketplaceHref() },
          { label: "Stores", href: marketplaceStoresHref() },
          { label: store.name },
        ]}
        description={`Browse ${store.name}’s live catalog. Availability is confirmed from the selected product, store and delivery details.`}
        emptyDescription="This storefront does not have matching products at the moment."
        emptyTitle="No published products yet"
        filters={filters}
        retainedFilters={{ store: store.slug }}
        result={result}
        route={{ kind: "store", storeSlug: store.slug }}
        titleAs="h2"
        title="Store Catalog"
      />
      {afterCatalogueBanner && <StorePromotionBanner banner={afterCatalogueBanner} />}
    </main>
  );
}


function StorePromotionBanner({ banner }: { banner: NonNullable<Awaited<ReturnType<typeof publicSellerBanner>>> }) {
  return <section aria-label="Store promotion" className="mx-auto my-5 max-w-6xl px-4">
    <a href={banner.href} className="block overflow-hidden rounded-xl border">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`/api/catalog/media/${banner.assetReference}`} alt={banner.altText} className="h-auto w-full object-contain" loading="lazy" />
    </a>
  </section>;
}
