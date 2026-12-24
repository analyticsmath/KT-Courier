import { orderQuantities } from "@/lib/catalog/order-quantity";
import { matchesStorefrontCategory, storefrontCategoryPredicate } from "@/lib/storefront/storefront-category-discovery";
import { CatalogFulfilmentMode, CatalogProductCondition, Prisma, StorefrontAvailabilityState } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { activePublicProductDocumentSql, activeQaProductDocumentSql, storefrontOrderTermsSql } from "@/lib/storefront/sql-store-publication";
import { normalizeStorefrontQuery } from "@/lib/storefront/search/storefront-query-normalization";
import type { StorefrontDocument } from "@/lib/storefront/storefront-types";

export const STOREFRONT_SEARCH_INDEX_VERSION = "postgres-organic-v1";

export type StorefrontSearchAdapter = {
  indexDocument(document: StorefrontDocument): Promise<void>;
  removeDocument(publicReference: string): Promise<void>;
  search(input: {
    query?: string;
    storeSlug?: string;
    categoryPath?: string;
    brand?: string;
    minPrice?: string;
    maxPrice?: string;
    availability?: readonly string[];
    condition?: readonly string[];
    fulfilment?: readonly string[];
    limit?: number;
    offset?: number;
  }): Promise<StorefrontDocument[]>;
  suggest(input: { query: string; limit: number }): Promise<StorefrontDocument[]>;
  facet(input: { documents: StorefrontDocument[]; code: string }): Promise<Array<{ value: string; count: number }>>;
  health(): Promise<{ ok: boolean; indexVersion: string }>;
};

/** Deterministic adapter for unit/service tests; no network or provider SDK. */
export class InMemoryStorefrontSearchAdapter implements StorefrontSearchAdapter {
  private readonly documents = new Map<string, StorefrontDocument>();

  constructor(initial: readonly StorefrontDocument[] = []) { initial.forEach((document) => this.documents.set(document.publicReference, document)); }
  async indexDocument(document: StorefrontDocument) { this.documents.set(document.publicReference, document); }
  async removeDocument(publicReference: string) { this.documents.delete(publicReference); }
  async search(input: {
    query?: string;
    storeSlug?: string;
    categoryPath?: string;
    brand?: string;
    minPrice?: string;
    maxPrice?: string;
    availability?: readonly string[];
    condition?: readonly string[];
    fulfilment?: readonly string[];
    limit?: number;
    offset?: number;
  }) {
    const query = input.query ? normalizeStorefrontQuery(input.query).value : "";
    const minPrice = input.minPrice ? Number(input.minPrice) : null;
    const maxPrice = input.maxPrice ? Number(input.maxPrice) : null;
    const offset = input.offset ?? 0;
    const limit = input.limit ?? Number.POSITIVE_INFINITY;

    const filtered = [...this.documents.values()]
      .filter((document) => !query || document.searchText.toLocaleLowerCase("en-ZA").includes(query) || document.normalizedTitle.includes(query))
      .filter((document) => !input.storeSlug || document.storeSlug === input.storeSlug)
      .filter((document) => !input.categoryPath || matchesStorefrontCategory(document, input.categoryPath))
      .filter((document) => !input.brand || document.brandReference === input.brand || document.brandName?.toLocaleLowerCase("en-ZA").replace(/\s+/g, "-") === input.brand)
      .filter((document) => minPrice === null || Number(document.price.amount) >= minPrice)
      .filter((document) => maxPrice === null || Number(document.price.amount) <= maxPrice)
      .filter((document) => !input.availability?.length || input.availability.includes(document.availability))
      .filter((document) => !input.condition?.length || input.condition.includes(document.condition))
      .filter((document) => !input.fulfilment?.length || input.fulfilment.includes(document.fulfilmentMode));

    return filtered.slice(offset, offset + limit);
  }
  async suggest(input: { query: string; limit: number }) { return this.search({ query: input.query, limit: input.limit }); }
  async facet(input: { documents: StorefrontDocument[]; code: string }) {
    const counts = new Map<string, number>();
    for (const document of input.documents) {
      const value = document.filterableAttributes[input.code];
      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) counts.set(String(item), (counts.get(String(item)) ?? 0) + 1);
    }
    return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => a.value.localeCompare(b.value));
  }
  async health() { return { ok: true, indexVersion: STOREFRONT_SEARCH_INDEX_VERSION }; }
}

type StorefrontDocumentRow = {
  orderTerms?: { minimumQuantity: number; quantityStep: number; acceptsOrdersWithoutStockCount: boolean | null } | null;
  publicReference: string; publicationVersion: string; productPublicReference: string; productSlug: string; productScope: StorefrontDocument["productScope"]; variantPublicReference: string; offerPublicReference: string; storePublicReference: string; storeSlug: string; categoryPublicReference: string; categoryPath: string; productTypeCode: string; productTypeVersion: number; brandPublicReference: string | null; brandName: string | null; title: string; normalizedTitle: string; shortDescription: string | null; publicDescription: string | null; searchText: string; searchableAttributes: unknown; filterableAttributes: unknown; variantOptions: unknown; condition: StorefrontDocument["condition"]; fulfilmentMode: StorefrontDocument["fulfilmentMode"]; sellingUnit: StorefrontDocument["sellingUnit"]; pricePublicReference: string; priceAmount: { toFixed?: (precision: number) => string } | string | number; currency: "ZAR"; priceIncludesTax: boolean; unitPriceAmount: { toFixed?: (precision: number) => string } | string | number | null; unitPriceUnit: string | null; unitPriceQuantity: { toFixed?: (precision: number) => string } | string | number | null; availabilityState: StorefrontDocument["availability"]; primaryMediaPublicReference: string | null; primaryMediaWidth: number | null; primaryMediaHeight: number | null; primaryMediaAlt: string | null; mediaGallery: unknown; publishedAt: Date; sourceUpdatedAt: Date; searchable: boolean; indexable: boolean;
};

function asRecord(value: unknown): Record<string, string | number | boolean | string[]> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, string | number | boolean | string[]> : {};
}
function asMediaGallery(value: unknown): StorefrontDocument["mediaGallery"] {
  if (!Array.isArray(value)) return undefined;
  const items = value.flatMap((item) => {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { publicReference?: unknown }).publicReference === "string" &&
      typeof (item as { width?: unknown }).width === "number" &&
      typeof (item as { height?: unknown }).height === "number" &&
      typeof (item as { alt?: unknown }).alt === "string"
    ) {
      return [{
        publicReference: (item as { publicReference: string }).publicReference,
        width: (item as { width: number }).width,
        height: (item as { height: number }).height,
        alt: (item as { alt: string }).alt,
        role: typeof (item as { role?: unknown }).role === "string" ? (item as { role: string }).role : undefined,
      }];
    }
    return [];
  });
  return items.length ? items : undefined;
}
function decimal(value: StorefrontDocumentRow["priceAmount"] | StorefrontDocumentRow["unitPriceAmount"] | StorefrontDocumentRow["unitPriceQuantity"]): string | undefined {
  if (value === null || value === undefined) return undefined;
  return typeof value === "object" && "toFixed" in value && typeof value.toFixed === "function" ? value.toFixed(2) : String(value);
}
export function storefrontRowToDocument(row: StorefrontDocumentRow): StorefrontDocument {
  const primaryMedia = row.primaryMediaPublicReference && row.primaryMediaWidth && row.primaryMediaHeight && row.primaryMediaAlt
    ? { publicReference: row.primaryMediaPublicReference, width: row.primaryMediaWidth, height: row.primaryMediaHeight, alt: row.primaryMediaAlt }
    : undefined;
  const mediaGallery = asMediaGallery(row.mediaGallery) ?? (primaryMedia ? [primaryMedia] : undefined);
  return {
    ...(row.orderTerms ? orderQuantities(row.orderTerms) : {}),
    ...(row.orderTerms?.acceptsOrdersWithoutStockCount === true ? { acceptsOrdersWithoutStockCount: true } : {}),
    publicReference: row.publicReference, publicationVersion: row.publicationVersion, productReference: row.productPublicReference, productSlug: row.productSlug, productScope: row.productScope, variantReference: row.variantPublicReference, offerReference: row.offerPublicReference, storeReference: row.storePublicReference, storeSlug: row.storeSlug, categoryReference: row.categoryPublicReference, categoryPath: row.categoryPath, productTypeCode: row.productTypeCode, productTypeVersion: row.productTypeVersion, ...(row.brandPublicReference ? { brandReference: row.brandPublicReference } : {}), ...(row.brandName ? { brandName: row.brandName } : {}), title: row.title, normalizedTitle: row.normalizedTitle, ...(row.shortDescription ? { shortDescription: row.shortDescription } : {}), ...(row.publicDescription ? { description: row.publicDescription } : {}), searchText: row.searchText, searchableAttributes: asRecord(row.searchableAttributes), filterableAttributes: asRecord(row.filterableAttributes), variantOptions: asRecord(row.variantOptions) as Record<string, string>, condition: row.condition, fulfilmentMode: row.fulfilmentMode, sellingUnit: row.sellingUnit, price: { publicReference: row.pricePublicReference, amount: decimal(row.priceAmount) ?? "0.00", currency: row.currency, includesTax: row.priceIncludesTax, ...(row.unitPriceAmount ? { unitAmount: decimal(row.unitPriceAmount) } : {}), ...(row.unitPriceUnit ? { unit: row.unitPriceUnit } : {}), ...(row.unitPriceQuantity ? { quantity: decimal(row.unitPriceQuantity) } : {}) }, availability: row.availabilityState, ...(primaryMedia ? { primaryMedia } : {}), ...(mediaGallery ? { mediaGallery } : {}), publishedAt: row.publishedAt.toISOString(), sourceUpdatedAt: row.sourceUpdatedAt.toISOString(), searchable: row.searchable, indexable: row.indexable,
  };
}

const SELECT_DOCUMENT = Prisma.sql`SELECT ${storefrontOrderTermsSql} AS "orderTerms", "publicReference", "publicationVersion", "productPublicReference", "productSlug", "productScope", "variantPublicReference", "offerPublicReference", "storePublicReference", "storeSlug", "categoryPublicReference", "categoryPath", "productTypeCode", "productTypeVersion", "brandPublicReference", "brandName", "title", "normalizedTitle", "shortDescription", "publicDescription", "searchText", "searchableAttributes", "filterableAttributes", "variantOptions", "condition", "fulfilmentMode", "sellingUnit", "pricePublicReference", "priceAmount", "currency", "priceIncludesTax", "unitPriceAmount", "unitPriceUnit", "unitPriceQuantity", "availabilityState", "primaryMediaPublicReference", "primaryMediaWidth", "primaryMediaHeight", "primaryMediaAlt", "mediaGallery", "publishedAt", "sourceUpdatedAt", "searchable", "indexable" FROM "StorefrontProductDocument"`;

/** PostgreSQL-only implementation using parameterised exact, prefix and trigram candidates. */
export class PostgresStorefrontSearchAdapter implements StorefrontSearchAdapter {
  async indexDocument(document: StorefrontDocument) { void document; /* The projection table is the index; writing is owned by the projection service. */ }
  async removeDocument(publicReference: string) { void publicReference; /* Withdrawal is owned by the projection service to retain evidence. */ }
  async search(input: {
    query?: string;
    storeSlug?: string;
    categoryPath?: string;
    brand?: string;
    minPrice?: string;
    maxPrice?: string;
    availability?: readonly string[];
    condition?: readonly string[];
    fulfilment?: readonly string[];
    limit?: number;
    offset?: number;
  }): Promise<StorefrontDocument[]> {
    const limit = input.limit !== undefined ? Math.max(1, input.limit) : 100000;
    const normalized = input.query ? normalizeStorefrontQuery(input.query).value : "";
    const clauses = [Prisma.sql`"status" = 'ACTIVE'`, Prisma.sql`"searchable" = true`, activePublicProductDocumentSql];
    if (input.storeSlug) clauses.push(Prisma.sql`"storeSlug" = ${input.storeSlug}`);
    if (input.categoryPath) {
      clauses.push(storefrontCategoryPredicate(input.categoryPath));
    }
    if (input.brand) {
      clauses.push(Prisma.sql`("brandPublicReference" = ${input.brand} OR "brandName" ILIKE ${input.brand.replace(/-/g, " ")})`);
    }
    if (input.minPrice) {
      const min = Number(input.minPrice);
      if (Number.isFinite(min)) clauses.push(Prisma.sql`"priceAmount" >= ${min}`);
    }
    if (input.maxPrice) {
      const max = Number(input.maxPrice);
      if (Number.isFinite(max)) clauses.push(Prisma.sql`"priceAmount" <= ${max}`);
    }
    if (input.availability?.length) {
      const values = input.availability.filter((value) => Object.values(StorefrontAvailabilityState).includes(value as StorefrontAvailabilityState));
      if (!values.length) return [];
      clauses.push(Prisma.sql`"availabilityState" IN (${Prisma.join(values.map((value) => Prisma.sql`${value}::"StorefrontAvailabilityState"`))})`);
    }
    if (input.condition?.length) {
      const values = input.condition.filter((value) => Object.values(CatalogProductCondition).includes(value as CatalogProductCondition));
      if (!values.length) return [];
      clauses.push(Prisma.sql`"condition" IN (${Prisma.join(values.map((value) => Prisma.sql`${value}::"CatalogProductCondition"`))})`);
    }
    if (input.fulfilment?.length) {
      const values = input.fulfilment.filter((value) => Object.values(CatalogFulfilmentMode).includes(value as CatalogFulfilmentMode));
      if (!values.length) return [];
      clauses.push(Prisma.sql`"fulfilmentMode" IN (${Prisma.join(values.map((value) => Prisma.sql`${value}::"CatalogFulfilmentMode"`))})`);
    }
    if (normalized) {
      clauses.push(Prisma.sql`("normalizedTitle" LIKE ${`${normalized}%`} OR "searchText" ILIKE ${`%${normalized}%`})`);
    }
    const orderBy = normalized
      ? Prisma.sql`ORDER BY CASE WHEN "normalizedTitle" = ${normalized} THEN 0 WHEN "normalizedTitle" LIKE ${`${normalized}%`} THEN 1 ELSE 2 END, "publicReference" ASC`
      : Prisma.sql`ORDER BY "publishedAt" DESC, "publicReference" ASC`;

    const limitClause = Number.isFinite(limit) ? Prisma.sql`LIMIT ${limit}` : Prisma.empty;
    const offsetClause = input.offset !== undefined && input.offset > 0 ? Prisma.sql`OFFSET ${input.offset}` : Prisma.empty;

    const rows = await prisma.$queryRaw<StorefrontDocumentRow[]>(
      Prisma.sql`${SELECT_DOCUMENT} WHERE ${Prisma.join(clauses, " AND ")} ${orderBy} ${limitClause} ${offsetClause}`
    );
    return rows.map(storefrontRowToDocument);
  }
  async suggest(input: { query: string; limit: number }) { return this.search({ query: input.query, limit: Math.min(input.limit, 10) }); }
  async facet(input: { documents: StorefrontDocument[]; code: string }) { return new InMemoryStorefrontSearchAdapter(input.documents).facet(input); }
  async health() {
    try { await prisma.$queryRaw`SELECT 1`; return { ok: true, indexVersion: STOREFRONT_SEARCH_INDEX_VERSION }; }
    catch { return { ok: false, indexVersion: STOREFRONT_SEARCH_INDEX_VERSION }; }
  }
}

export async function loadStorefrontDocuments(input: { productReference?: string; productReferences?: readonly string[]; variantReference?: string; variantReferences?: readonly string[]; storeSlug?: string; categoryPath?: string; limit?: number; qaAcceptanceStoreOnly?: boolean }): Promise<StorefrontDocument[]> {
  const clauses = [
    Prisma.sql`"status" = 'ACTIVE'`,
    input.qaAcceptanceStoreOnly ? activeQaProductDocumentSql : activePublicProductDocumentSql,
  ];
  if (input.productReference) clauses.push(Prisma.sql`"productPublicReference" = ${input.productReference}`);
  if (input.variantReference) clauses.push(Prisma.sql`"variantPublicReference" = ${input.variantReference}`);
  const referenceClauses = [
    ...(input.productReferences?.length ? [Prisma.sql`"productPublicReference" IN (${Prisma.join([...new Set(input.productReferences)].slice(0, 100))})`] : []),
    ...(input.variantReferences?.length ? [Prisma.sql`"variantPublicReference" IN (${Prisma.join([...new Set(input.variantReferences)].slice(0, 100))})`] : []),
  ];
  if (referenceClauses.length) clauses.push(Prisma.sql`(${Prisma.join(referenceClauses, " OR ")})`);
  if (input.storeSlug) clauses.push(Prisma.sql`"storeSlug" = ${input.storeSlug}`);
  if (input.categoryPath) {
    clauses.push(storefrontCategoryPredicate(input.categoryPath));
  }
  const limit = input.limit ?? 100000;
  const rows = await prisma.$queryRaw<StorefrontDocumentRow[]>(Prisma.sql`${SELECT_DOCUMENT} WHERE ${Prisma.join(clauses, " AND ")} ORDER BY "priceAmount" ASC, "publicReference" ASC LIMIT ${Math.max(1, limit)}`);
  return rows.map(storefrontRowToDocument);
}
