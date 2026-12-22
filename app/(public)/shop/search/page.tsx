import type { Metadata } from "next";
import Link from "next/link";
import { CommerceResultsLayout } from "@/components/public-v2/commerce";
import { SearchMarketplaceHero } from "@/components/public-v2/commerce/SearchMarketplaceHero";
import { MarketplaceSearchDiscovery } from "@/components/public-v2/marketplace/MarketplaceResults";
import styles from "@/components/public-v2/commerce/commerce.module.css";
import {
  marketplaceCategoryHref,
  marketplaceHref,
  marketplaceSearchHref,
  marketplaceStoreHref,
} from "@/lib/public-marketplace/routes";
import { parseMarketplaceSearchParams, type MarketplaceSearchParams } from "@/lib/public-marketplace/search-params";
import { getStorefrontCategory, getStorefrontStore } from "@/lib/services/storefront-catalog.service";
import { PostgresStorefrontSearchAdapter } from "@/lib/storefront/search/storefront-search-adapter";
import { StorefrontSearchService } from "@/lib/storefront/search/storefront-search.service";

export const metadata: Metadata = {
  title: "Search Marketplace | KT Couriers",
  description: "Search published products across local stores connected to the KT Couriers marketplace.",
  robots: { index: false, follow: true },
};

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<MarketplaceSearchParams>;
}) {
  const rawSearchParams = await searchParams;
  const filters = parseMarketplaceSearchParams(rawSearchParams);
  const openMobileFilters = rawSearchParams.openFilters === "1" ||
    (Array.isArray(rawSearchParams.openFilters) && rawSearchParams.openFilters.includes("1"));
  const service = new StorefrontSearchService(new PostgresStorefrontSearchAdapter());
  const [result, suggestions] = await Promise.all([
    service.search(filters),
    filters.q ? service.suggest(filters.q) : Promise.resolve(null),
  ]);

  const [stores, categories] = suggestions
    ? await Promise.all([
        Promise.all(suggestions.stores.map((store) => getStorefrontStore(store.slug, { includeProducts: false }))).then((records) =>
          records.filter((record): record is NonNullable<typeof record> => Boolean(record))
        ),
        Promise.all(suggestions.categories.map((category) => getStorefrontCategory(category.path, { includeProducts: false }))).then((records) =>
          records.filter((record): record is NonNullable<typeof record> => Boolean(record))
        ),
      ])
    : [[], []];

  const title = filters.q ? `Results for “${filters.q}”` : "Search the Marketplace";

  const context = result.correction || categories.length > 0 || stores.length > 0 ? (
    <div className={styles.searchResultsContext}>
      {/* Did you mean suggestion */}
      {result.correction && (
        <p className={styles.searchCorrection}>
          Did you mean:{" "}
          <Link
            className={styles.sectionDirectLink}
            href={marketplaceSearchHref({ q: result.correction })}
          >
            {result.correction}
          </Link>
        </p>
      )}

      {/* Suggested Matching Categories or Stores */}
      {(categories.length > 0 || stores.length > 0) && (
        <div className={styles.searchDiscoveryGroups}>
          {categories.length > 0 && (
            <div className={styles.searchDiscoveryGroup}>
              <span className={styles.searchDiscoveryLabel}>
                Categories:
              </span>
              {categories.map((cat) => {
                const catHref = marketplaceCategoryHref(cat.path) ?? marketplaceHref();
                return (
                  <Link
                    className={styles.searchDiscoveryChip}
                    href={catHref}
                    key={cat.reference}
                  >
                    {cat.name}
                  </Link>
                );
              })}
            </div>
          )}

          {stores.length > 0 && (
            <div className={styles.searchDiscoveryGroup}>
              <span className={styles.searchDiscoveryLabel}>
                Storefronts:
              </span>
              {stores.map((store) => {
                const storeHref = marketplaceStoreHref(store.slug) ?? marketplaceHref();
                return (
                  <Link
                    className={styles.searchDiscoveryChip}
                    href={storeHref}
                    key={store.reference}
                  >
                    {store.name}
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Compatibility Discovery Helper */}
      <div style={{ display: "none" }}>
        <MarketplaceSearchDiscovery categories={categories} stores={stores} />
      </div>
    </div>
  ) : null;

  return (
    <main className={styles.commerceRoot} id="storefront-content">
      <CommerceResultsLayout
        breadcrumbs={[
          { label: "Shop", href: marketplaceHref() },
          { label: "Search" },
        ]}
        context={context}
        hero={<SearchMarketplaceHero query={filters.q || ""} />}
        hideDefaultIntro
        description="Search results across local independent stores and marketplace categories."
        emptyDescription="We couldn’t find products matching your search. Try searching for a broader term or browse all categories."
        emptyTitle="No results found"
        filters={filters}
        initialMobileFiltersOpen={openMobileFilters}
        result={result}
        route={{ kind: "search" }}
        title={title}
      />
    </main>
  );
}
