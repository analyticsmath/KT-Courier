export const storeDirectoryViews = {
  CHECKOUT_BLOCKED: "Checkout blocked",
  PENDING: "Pending approval",
  DRAFT: "Draft",
  CORRECTIONS: "Awaiting corrections",
  SUBMITTED: "Submitted for review",
  NO_DEFAULT_PICKUP: "Incomplete collection",
  INCOMPLETE: "Incomplete setup",
  ALL: "All stores",
  ACTIVE: "Active accounts",
  LIVE: "Live in marketplace",
  SUSPENDED: "Paused",
  DISABLED: "Disabled",
} as const;
export type StoreDirectoryView = keyof typeof storeDirectoryViews;
export const directoryViews = Object.keys(storeDirectoryViews) as StoreDirectoryView[];
export const countFields = {
  minProducts: "Min products",
  maxProducts: "Max products",
  minOrders: "Min orders",
  maxOrders: "Max orders",
} as const;
export const ratingChoices = ["unrated", "1", "2", "3", "4", "5"] as const;
export type StoreMetricsFilter = Partial<Record<keyof typeof countFields, number>> & {
  rating?: typeof ratingChoices[number];
};

type Query = Record<string, string | string[] | undefined>;
export function parseStoreDirectory(query: Query, fallback: StoreDirectoryView) {
  const view = directoryViews.find(value => value === query.status) ?? fallback;
  const search = typeof query.search === "string" ? query.search.trim().slice(0, 100) : "";
  const fields: Record<string, string> = {};
  if (search) fields.search = search;
  const metrics: StoreMetricsFilter = {};
  for (const field of Object.keys(countFields) as (keyof typeof countFields)[]) {
    const value = query[field];
    if (typeof value === "string" && /^\d{1,10}$/.test(value) && Number(value) <= 2_147_483_647) {
      metrics[field] = Number(value);
      fields[field] = String(metrics[field]);
    }
  }
  const rating = ratingChoices.find(value => value === query.rating);
  if (rating) {
    fields.rating = rating;
    metrics.rating = rating;
  }
  const status = view === "DRAFT" || view === "SUBMITTED" ? "PENDING" : view === "LIVE" || view === "INCOMPLETE" ? "ACTIVE"
    : view === "PENDING" || view === "ACTIVE" || view === "DISABLED" || view === "SUSPENDED" ? view : undefined;
  return {
    view, fields,
    options: {
      status, search: search || undefined, metrics,
      missingDefaultPickup: view === "NO_DEFAULT_PICKUP",
      checkoutBlocked: view === "CHECKOUT_BLOCKED" || view === "INCOMPLETE",
      draft: view === "DRAFT", corrections: view === "CORRECTIONS", submitted: view === "SUBMITTED", live: view === "LIVE",
    },
  };
}

export function matchesStoreMetrics(row: {
  productCount: number; marketplaceOrderCount: number; sellerRatingAverage: number | null;
}, filter: StoreMetricsFilter) {
  return row.productCount >= (filter.minProducts ?? 0) && row.productCount <= (filter.maxProducts ?? Infinity)
    && row.marketplaceOrderCount >= (filter.minOrders ?? 0) && row.marketplaceOrderCount <= (filter.maxOrders ?? Infinity)
    && (!filter.rating || (filter.rating === "unrated" ? row.sellerRatingAverage === null
      : row.sellerRatingAverage !== null && row.sellerRatingAverage >= Number(filter.rating)));
}
