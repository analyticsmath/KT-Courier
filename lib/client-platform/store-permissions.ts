export const STORE_MODULES = [
  "orders",
  "deliveries",
  "products",
  "marketing",
  "finance",
  "marketing.promotions",
  "marketing.advertising",
  "marketing.artwork",
  "marketing.funding",
  "finance.reports",
  "finance.earnings",
  "reviews",
  "chat",
  "settings",
] as const;
export type StoreModule = (typeof STORE_MODULES)[number];
export const STORE_MODULE_LABELS: Record<StoreModule, string> = {
  orders: "Orders",
  deliveries: "Deliveries",
  products: "Products",
  marketing: "All marketing (includes funding)",
  finance: "All finance (includes money actions)",
  "marketing.promotions": "Promotions and discount campaigns",
  "marketing.advertising": "Advertising drafts and campaign management",
  "marketing.artwork": "Marketing artwork",
  "marketing.funding": "Advertising funding and payment preparation",
  "finance.reports": "Reports and expense history",
  "finance.earnings": "Earnings history",
  reviews: "Reviews",
  chat: "Chat",
  settings: "Settings",
};
export const STORE_ROLE_PRESETS: Record<string, readonly StoreModule[]> = {
  Operations: ["orders", "deliveries"],
  Marketing: ["marketing.promotions", "marketing.advertising", "marketing.artwork"],
  "Reporting": ["finance.reports", "finance.earnings"],
  Finance: ["finance"],
  "Customer service": ["orders", "reviews", "chat"],
};
export function membershipAllows(
  permissions: unknown,
  section: StoreModule | null,
) {
  return (
    !!section &&
    Array.isArray(permissions) &&
    (permissions.includes(section) ||
      (section.includes(".") && permissions.includes(section.split(".")[0])))
  );
}
export function moduleForPermission(key: string): StoreModule | null {
  if (/^catalog\.(read|manage|submit|pricing|inventory|imports)/.test(key))
    return "products";
  if (/^(store_orders|orders|dispatch)/.test(key)) return "orders";
  if (key === "advertising.fund_own_store" || key === "managed_marketing_requests.pay_own")
    return "marketing.funding";
  if (/^(promotions|store_promotions)\./.test(key))
    return "marketing.promotions";
  if (/^(advertising|managed_marketing)/.test(key))
    return "marketing.advertising";
  if (/^store_report\.(read|generate|export)$/.test(key)) return "finance.reports";
  if (key === "store_earnings.read") return "finance.earnings";
  if (
    /^(store_subscriptions|subscriptions|store_earnings|withdrawals|payout|store_report|reports|ledger|payments)/.test(
      key,
    )
  )
    return "finance";
  return null;
}
export function moduleForStorePath(path: string): StoreModule | null {
  const p = path.replace(/^\/api\/store|^\/store/, "");
  if (/^\/(catalog|products)/.test(p)) return "products";
  if (/^\/(orders|marketplace-orders)/.test(p)) return "orders";
  if (/^\/(new-delivery|addresses)/.test(p)) return "deliveries";
  if (/^\/(ads|managed-marketing)\/.*\/(funding|payment)(?:\/|$)/.test(p))
    return "marketing.funding";
  if (/^\/(promotions|promotion-drafts|coupons|campaigns)(?:\/|$)/.test(p))
    return "marketing.promotions";
  if (/^\/(advertising|ads|managed-marketing)(?:\/|$)/.test(p))
    return "marketing.advertising";
  if (/^\/(marketing-media|banners)(?:\/|$)/.test(p)) return "marketing.artwork";
  if (/^\/(expenses?|reports)(?:\/|$)/.test(p)) return "finance.reports";
  if (/^\/earnings(?:\/|$)/.test(p)) return "finance.earnings";
  if (/^\/(wallet|subscription|payout)/.test(p)) return "finance";
  if (/^\/support-history/.test(p)) return "settings";
  if (/^\/reviews/.test(p)) return "reviews";
  if (/^\/(chat|support|notifications)/.test(p)) return "chat";
  if (/^\/(profile|pickup-address)/.test(p)) return "settings";
  return null; // Employee management and unknown modules stay owner-only.
}
