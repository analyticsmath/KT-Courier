import type { MetadataRoute } from "next";
import { listStorefrontCategories, listStorefrontCollections, listStorefrontStores } from "@/lib/services/storefront-catalog.service";
import { marketplaceCategoryHref, marketplaceCollectionHref, marketplaceProductHref, marketplaceStoreHref, marketplaceVariantHref } from "@/lib/public-marketplace/routes";
import { PostgresStorefrontSearchAdapter } from "@/lib/storefront/search/storefront-search-adapter";
import { storefrontPublicExposureAllowed } from "@/lib/storefront/storefront-production-lock";
import { canonicalSiteOrigin } from "@/lib/public-site/site-origin";

const BASE_URL = canonicalSiteOrigin.origin;
const SEGMENTS = ["categories", "products", "variants", "stores", "collections"] as const;

export const dynamic = "force-dynamic";

/** Sitemap entries come only from the same active public projections as the pages. */
export async function generateSitemaps() { return SEGMENTS.map((id) => ({ id })); }

export default async function sitemap({ id }: { id: Promise<string> }): Promise<MetadataRoute.Sitemap> {
  if (!storefrontPublicExposureAllowed()) return [];

  const segment = await id;
  if (segment === "categories") return (await listStorefrontCategories()).flatMap((category) => { const href = marketplaceCategoryHref(category.path); return href ? [{ url: `${BASE_URL}${href}`, lastModified: category.updatedAt, changeFrequency: "weekly" as const }] : []; });
  if (segment === "stores") {
    const entries = new Map<string, MetadataRoute.Sitemap[number]>();
    const limit = 100;
    for (let offset = 0; offset < 50_000; offset += limit) {
      const stores = await listStorefrontStores({ limit, offset });
      for (const store of stores) {
        const href = marketplaceStoreHref(store.slug);
        if (href) entries.set(href, { url: `${BASE_URL}${href}`, changeFrequency: "weekly" });
      }
      if (stores.length < limit) break;
    }
    return [...entries.values()];
  }
  if (segment === "collections") return (await listStorefrontCollections()).flatMap((collection) => { const href = marketplaceCollectionHref(collection.slug); return href ? [{ url: `${BASE_URL}${href}`, changeFrequency: "weekly" as const }] : []; });

  if (segment !== "products" && segment !== "variants") return [];

  const adapter = new PostgresStorefrontSearchAdapter();
  const entries = new Map<string, MetadataRoute.Sitemap[number]>();
  const limit = 200;
  for (let offset = 0; offset < 50_000; offset += limit) {
    const documents = await adapter.search({ limit, offset });
    for (const document of documents) {
      if (!document.indexable) continue;
      const href = segment === "products"
        ? marketplaceProductHref(document.productSlug, document.productReference)
        : marketplaceVariantHref(document.productSlug, document.productReference, document.variantReference);
      if (href && !entries.has(href)) {
        entries.set(href, { url: `${BASE_URL}${href}`, lastModified: document.sourceUpdatedAt, changeFrequency: "weekly" });
      }
    }
    if (documents.length < limit) break;
  }
  return [...entries.values()];
}
