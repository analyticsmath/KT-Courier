import { PERMISSIONS } from "@/lib/auth/permission-keys";
import type { UserRole } from "@/types/db";
import type {
  ProtectedApplicationContext,
  ProtectedNavigationGroup,
  ProtectedNavigationItem,
  ProtectedNavigationProjection,
} from "@/components/protected-v2/navigation/types";

export type { ProtectedApplicationContext, ProtectedNavigationGroup, ProtectedNavigationItem, ProtectedNavigationProjection };

const C = {
  CUSTOMER: ["CUSTOMER"],
  STORE: ["STORE"],
  DRIVER: ["DRIVER"],
  PROMOTER: ["PROMOTER"],
  DEVELOPER: ["DEVELOPER"],
  ADMIN: ["ADMIN", "SUPER_ADMIN"],
  SUPER_ADMIN: ["SUPER_ADMIN"],
} as const satisfies Record<string, readonly ProtectedApplicationContext[]>;

/**
 * A context is a presentation workspace, not a role. Applicant intentionally
 * has no entry here: it remains outside the formal protected-role shell until
 * its dedicated R19 authority is adopted.
 */
export const PROTECTED_CONTEXTS_BY_ROLE: Readonly<Record<UserRole, readonly ProtectedApplicationContext[]>> = {
  CUSTOMER: ["CUSTOMER", "DEVELOPER"],
  STORE: ["STORE", "DEVELOPER"],
  DRIVER: ["DRIVER"],
  PROMOTER: ["PROMOTER"],
  ADMIN: ["ADMIN"],
  SUPER_ADMIN: ["ADMIN", "SUPER_ADMIN"],
};

export const PROTECTED_NAVIGATION_REGISTRY: readonly ProtectedNavigationItem[] = [
  { id: "customer-overview", label: "Overview", href: "/account", icon: "home", group: "Workspace", exact: true, mobilePriority: 1, contexts: C.CUSTOMER },
  { id: "customer-shop", label: "Shop", href: "/shop", icon: "store", group: "Workspace", mobilePriority: 2, contexts: C.CUSTOMER },
  { id: "customer-request", label: "Request delivery", href: "/account/request-delivery", icon: "plus", group: "Workspace", mobilePriority: 3, contexts: C.CUSTOMER },
  { id: "customer-orders", label: "My deliveries", href: "/account/orders", icon: "package", group: "Workspace", mobilePriority: 4, contexts: C.CUSTOMER },
  { id: "customer-wallet", label: "Wallet", href: "/account/wallet", icon: "wallet", group: "Finance", mobilePriority: 5, contexts: C.CUSTOMER },
  { id: "customer-promotions", label: "Offers and referrals", href: "/account/promotions", icon: "chart", group: "Finance", contexts: C.CUSTOMER },
  { id: "customer-refunds", label: "Refunds", href: "/account/refunds", icon: "credit-card", group: "Finance", contexts: C.CUSTOMER },
  { id: "customer-addresses", label: "Saved addresses", href: "/account/addresses", icon: "map", group: "Account", contexts: C.CUSTOMER },
  { id: "customer-notifications", label: "Notifications", href: "/account/notifications", icon: "bell", group: "Account", contexts: C.CUSTOMER },
  { id: "customer-profile", label: "Account settings", href: "/account/profile", icon: "people", group: "Account", contexts: C.CUSTOMER },
  { id: "customer-support", label: "Support", href: "/account/support", icon: "support", group: "Account", contexts: C.CUSTOMER },

  { id: "customer-reviews", label: "My reviews", href: "/account/reviews", icon: "clipboard", group: "Account", contexts: C.CUSTOMER },
  { id: "store-chat", label: "Messages", href: "/store/chat", icon: "support", group: "Account", contexts: C.STORE },
  { id: "store-reviews", label: "Reviews", href: "/store/reviews", icon: "clipboard", group: "Account", contexts: C.STORE },
  { id: "driver-cash", label: "Cash collections", href: "/driver/cash", icon: "wallet", group: "Finance", contexts: C.DRIVER },
  { id: "admin-payment-policies", label:"Payment policies", href:"/admin/payment-policies", icon:"card", group:"Finance", requiredPermissions:["cod_operations.manage"], contexts:C.ADMIN },
  { id: "admin-store-order-policies", label:"Store-order policies", href:"/admin/store-order-policies", icon:"clipboard", group:"Operations", requiredPermissions:["store_order_policies.manage"], contexts:C.ADMIN },
  { id: "admin-cash-deposits", label: "Cash & banking", href: "/admin/cash-deposits", icon: "wallet", group: "Finance", requiredPermissions: ["cod_operations.manage"], contexts: C.ADMIN },
  { id: "driver-messages", label: "Messages", href: "/driver/messages", icon: "support", group: "Account", contexts: C.DRIVER },
  { id: "admin-support-chat", label: "Support inbox", href: "/admin/support-chat", icon: "support", group: "Operations", requiredPermissions:[PERMISSIONS.CLAIMS_INVESTIGATE],contexts:C.ADMIN },
  { id: "store-workspace", label: "Workspace", href: "/store/workspace", icon: "home", group: "Workspace", contexts: C.STORE },
  { id: "store-employees", label: "Employees", href: "/store/employees", icon: "people", group: "Account", contexts: C.STORE },
  { id: "store-overview", label: "Overview", href: "/store", icon: "home", group: "Workspace", exact: true, mobilePriority: 1, contexts: C.STORE },
  { id: "store-get-started", label: "Get started", href: "/store/get-started", icon: "clipboard", group: "Workspace", exact: true, contexts: C.STORE },
  { id: "store-orders", label: "Orders", href: "/store/orders", icon: "clipboard", group: "Workspace", mobilePriority: 2, contexts: C.STORE },
  { id: "store-delivery", label: "New delivery", href: "/store/new-delivery", icon: "plus", group: "Workspace", mobilePriority: 3, contexts: C.STORE },
  { id: "store-catalog", label: "Product catalog", href: "/store/catalog", icon: "archive", group: "Commerce", contexts: C.STORE },
  { id: "store-expenses", label:"Expenses", href:"/store/expenses", icon:"clipboard", group:"Finance", contexts:C.STORE },
  { id: "store-wallet", label: "Delivery wallet", href: "/store/wallet", icon: "wallet", group: "Finance", contexts: C.STORE },
  { id: "store-earnings", label: "Earnings", href: "/store/earnings", icon: "wallet", group: "Finance", mobilePriority: 4, contexts: C.STORE },
  { id: "store-withdrawals", label: "Withdrawals", href: "/store/withdrawals", icon: "wallet", group: "Finance", contexts: C.STORE },
  { id: "store-subscription", label: "Business plan", href: "/store/subscription", icon: "briefcase", group: "Finance", contexts: C.STORE },
  { id: "store-referrals", label: "Refer and earn", href: "/store/referrals", icon: "people", group: "Growth", contexts: C.STORE },
  { id: "store-promotions", label: "Coupons and promotions", href: "/store/promotions", icon: "chart", group: "Growth", contexts: C.STORE },
  { id: "store-advertising", label: "Advertising", href: "/store/advertising", icon: "chart", group: "Growth", contexts: C.STORE },
  { id: "store-marketing-media", label: "Marketing artwork", href: "/store/marketing-media", icon: "chart", group: "Growth", contexts: C.STORE },
  { id: "store-notifications", label: "Notifications", href: "/store/notifications", icon: "bell", group: "Account", mobilePriority: 5, contexts: C.STORE },
  { id: "store-support-history", label:"Support access history", href:"/store/support-history", icon:"shield", group:"Account", contexts:C.STORE },
  { id: "store-profile", label: "Store settings", href: "/store/profile", icon: "store", group: "Account", contexts: C.STORE },
  { id: "store-support", label: "Support", href: "/store/support", icon: "support", group: "Account", contexts: C.STORE },

  { id: "driver-overview", label: "Overview", href: "/driver", icon: "home", group: "Workspace", exact: true, mobilePriority: 1, contexts: C.DRIVER },
  { id: "driver-assignments", label: "Assignments", href: "/driver/assignments", icon: "route", group: "Workspace", mobilePriority: 2, contexts: C.DRIVER },
  { id: "driver-delivery", label: "Active delivery", href: "/driver/delivery", icon: "package", group: "Workspace", mobilePriority: 3, contexts: C.DRIVER },
  { id: "driver-availability", label: "Availability", href: "/driver/availability", icon: "activity", group: "Workspace", mobilePriority: 4, contexts: C.DRIVER },
  { id: "driver-earnings", label: "Earnings", href: "/driver/earnings", icon: "wallet", group: "Finance", mobilePriority: 5, contexts: C.DRIVER },
  { id: "driver-withdrawals", label: "Withdrawals", href: "/driver/withdrawals", icon: "wallet", group: "Finance", contexts: C.DRIVER },
  { id: "driver-notifications", label: "Notifications", href: "/driver/notifications", icon: "bell", group: "Account", contexts: C.DRIVER },
  { id: "driver-profile", label: "My profile", href: "/driver/profile", icon: "people", group: "Account", contexts: C.DRIVER },

  { id: "promoter-overview", label: "Overview", href: "/promoter", icon: "home", group: "Workspace", exact: true, mobilePriority: 1, contexts: C.PROMOTER },
  { id: "promoter-programs", label: "Programmes", href: "/promoter/programs", icon: "briefcase", group: "Workspace", requiredPermissions: [PERMISSIONS.PROMOTER_PROGRAMS_READ], contexts: C.PROMOTER },
  { id: "promoter-links", label: "Referral tools", href: "/promoter/links", icon: "route", group: "Workspace", requiredPermissions: [PERMISSIONS.PROMOTER_CODES_MANAGE_OWN], mobilePriority: 2, contexts: C.PROMOTER },
  { id: "promoter-referrals", label: "Referrals", href: "/promoter/referrals", icon: "people", group: "Workspace", requiredPermissions: [PERMISSIONS.PROMOTER_REFERRALS_READ_OWN], mobilePriority: 3, contexts: C.PROMOTER },
  { id: "promoter-earnings", label: "Earnings", href: "/promoter/earnings", icon: "wallet", group: "Finance", requiredPermissions: [PERMISSIONS.PROMOTER_EARNINGS_READ_OWN], mobilePriority: 4, contexts: C.PROMOTER },
  { id: "promoter-wallet", label: "Wallet", href: "/promoter/wallet", icon: "card", group: "Finance", requiredPermissions: [PERMISSIONS.PROMOTER_WALLET_READ_OWN], mobilePriority: 5, contexts: C.PROMOTER },
  { id: "promoter-withdrawals", label: "Withdrawals", href: "/promoter/withdrawals", icon: "credit-card", group: "Finance", requiredPermissions: [PERMISSIONS.PROMOTER_WITHDRAWALS_CREATE_OWN], contexts: C.PROMOTER },
  { id: "promoter-assets", label: "Assets", href: "/promoter/assets", icon: "folder", group: "Growth", requiredPermissions: [PERMISSIONS.PROMOTER_ASSETS_READ], contexts: C.PROMOTER },
  { id: "promoter-compliance", label: "Compliance", href: "/promoter/compliance", icon: "shield", group: "Account", contexts: C.PROMOTER },
  { id: "promoter-profile", label: "Profile", href: "/promoter/profile", icon: "people", group: "Account", requiredPermissions: [PERMISSIONS.PROMOTER_PROFILE_READ_OWN], contexts: C.PROMOTER },
  { id: "promoter-disputes", label: "Disputes", href: "/promoter/disputes", icon: "file", group: "Account", requiredPermissions: [PERMISSIONS.PROMOTER_DISPUTES_MANAGE_OWN], contexts: C.PROMOTER },
  { id: "promoter-notifications", label: "Notifications", href: "/promoter/notifications", icon: "bell", group: "Account", requiredPermissions: [PERMISSIONS.NOTIFICATION_READ_OWN], contexts: C.PROMOTER },
  { id: "promoter-support", label: "Support", href: "/promoter/support", icon: "support", group: "Account", contexts: C.PROMOTER },

  { id: "developer-docs", label: "Documentation", href: "/developers/documentation", icon: "book", group: "Integration", requiredPermissions: [PERMISSIONS.DEVELOPER_DOCUMENTATION_READ], contexts: C.DEVELOPER },
  { id: "developer-applications", label: "Applications", href: "/developers/applications", icon: "briefcase", group: "Integration", requiredPermissions: [PERMISSIONS.DEVELOPER_APPLICATION_READ_OWN], contexts: C.DEVELOPER },
  { id: "developer-credentials", label: "Credentials", href: "/developers/credentials", icon: "key", group: "Integration", requiredPermissions: [PERMISSIONS.DEVELOPER_CREDENTIAL_READ_OWN], contexts: C.DEVELOPER },
  { id: "developer-webhooks", label: "Webhooks", href: "/developers/webhooks", icon: "route", group: "Operations", requiredPermissions: [PERMISSIONS.DEVELOPER_WEBHOOK_READ_OWN], contexts: C.DEVELOPER },
  { id: "developer-usage", label: "Usage and quotas", href: "/developers/usage", icon: "chart", group: "Operations", requiredPermissions: [PERMISSIONS.DEVELOPER_API_USAGE_READ_OWN], contexts: C.DEVELOPER },

  { id: "admin-overview", label: "Overview", href: "/admin", icon: "home", group: "Command centre", exact: true, requiredPermissions: [PERMISSIONS.ADMIN_DASHBOARD_READ], contexts: C.ADMIN },
  { id: "super-admin-commerce", label: "Commerce command", href: "/admin/super-admin", icon: "store", group: "Command centre", contexts: C.SUPER_ADMIN },
  { id: "super-admin-qa-acceptance", label: "QA acceptance lane", href: "/admin/qa-acceptance", icon: "shield", group: "Command centre", requiredPermissions: [PERMISSIONS.SYSTEM_READINESS_MANAGE], contexts: C.SUPER_ADMIN },
  { id: "admin-orders", label: "Orders", href: "/admin/orders", icon: "clipboard", group: "Operations", requiredPermissions: [PERMISSIONS.ORDERS_READ], contexts: C.ADMIN },
  { id: "admin-dispatch", label: "Dispatch", href: "/admin/dispatch", icon: "route", group: "Operations", requiredPermissions: [PERMISSIONS.DISPATCH_READ], contexts: C.ADMIN },
  { id: "admin-pickup-exceptions", label: "Pickup exceptions", href: "/admin/pickup-exceptions", icon: "activity", group: "Operations", requiredPermissions: [PERMISSIONS.DISPATCH_READ], contexts: C.ADMIN },
  { id: "admin-regions", label: "Regions", href: "/admin/regions", icon: "map", group: "Operations", requiredPermissions: [PERMISSIONS.REGIONS_READ], contexts: C.ADMIN },
  { id: "admin-production-readiness", label: "Production readiness", href: "/admin/production-readiness", icon: "activity", group: "Command centre", requiredPermissions: [PERMISSIONS.SYSTEM_READINESS_READ], contexts: C.ADMIN },
  { id: "admin-shipping-package-policies", label: "Package handling policies", href: "/admin/shipping-package-policies", icon: "clipboard", group: "Operations", requiredPermissions: [PERMISSIONS.SHIPPING_PACKAGE_POLICIES_READ], contexts: C.ADMIN },
  { id: "admin-parcel-profiles", label: "Parcel profiles", href: "/admin/parcel-profiles", icon: "clipboard", group: "Operations", requiredPermissions: [PERMISSIONS.COMMERCIAL_CONFIGURATION_READ], contexts: C.ADMIN },
  { id: "admin-marketplace-delivery-policy", label: "Marketplace delivery", href: "/admin/marketplace-delivery-policy", icon: "card", group: "Operations", requiredPermissions: [PERMISSIONS.COMMERCIAL_CONFIGURATION_READ], contexts: C.ADMIN },
  { id: "admin-pricing", label: "Pricing", href: "/admin/pricing", icon: "card", group: "Operations", requiredPermissions: [PERMISSIONS.PRICING_READ], contexts: C.ADMIN },
  { id: "admin-delivery-configuration", label: "Delivery services and tariffs", href: "/admin/delivery-configuration", icon: "route", group: "Operations", requiredPermissions: [PERMISSIONS.COMMERCIAL_CONFIGURATION_MANAGE], contexts: C.ADMIN },
  { id: "admin-business-modules", label: "Business modules", href: "/admin/business-modules", icon: "store", group: "Operations", requiredPermissions: [PERMISSIONS.COMMERCIAL_CONFIGURATION_MANAGE], contexts: C.ADMIN },
  { id: "admin-users", label: "Users", href: "/admin/users", icon: "people", group: "People and network", requiredPermissions: [PERMISSIONS.USERS_READ], contexts: C.ADMIN },
  { id: "admin-employees", label: "Employees", href: "/admin/employees", icon: "briefcase", group: "People and network", requiredPermissions: [PERMISSIONS.EMPLOYEES_READ], contexts: C.ADMIN },
  { id: "admin-stores", label: "Stores", href: "/admin/stores", icon: "store", group: "People and network", requiredPermissions: [PERMISSIONS.STORES_READ], contexts: C.ADMIN },
  { id: "admin-drivers", label: "Drivers", href: "/admin/drivers", icon: "people", group: "People and network", requiredPermissions: [PERMISSIONS.DRIVERS_READ], contexts: C.ADMIN },
  { id: "admin-vehicles", label: "Vehicle approvals", href: "/admin/vehicles", icon: "clipboard", group: "People and network", requiredPermissions: [PERMISSIONS.DRIVERS_READ], contexts: C.ADMIN },
  { id: "admin-catalog", label: "Catalog", href: "/admin/catalog", icon: "archive", group: "Commerce", requiredPermissions: [PERMISSIONS.CATALOG_MODERATION_READ], contexts: C.ADMIN },
  { id: "admin-finance", label: "Finance overview", href: "/admin/finance", icon: "chart", group: "Finance", requiredPermissions: [PERMISSIONS.FINANCE_DASHBOARD_READ], contexts: C.ADMIN },
  { id: "admin-ledger", label: "Ledger", href: "/admin/ledger", icon: "book", group: "Finance", requiredPermissions: [PERMISSIONS.LEDGER_READ], contexts: C.ADMIN },
  { id: "admin-payments", label: "Payments", href: "/admin/payments", icon: "credit-card", group: "Finance", requiredPermissions: [PERMISSIONS.PAYMENTS_READ], contexts: C.ADMIN },
  { id: "admin-withdrawals", label: "Withdrawals", href: "/admin/withdrawals", icon: "wallet", group: "Finance", requiredPermissions: [PERMISSIONS.WITHDRAWALS_READ], contexts: C.ADMIN },
  { id: "admin-refunds", label: "Refunds", href: "/admin/refunds", icon: "card", group: "Finance", requiredPermissions: [PERMISSIONS.REFUNDS_READ], contexts: C.ADMIN },
  { id: "admin-commissions", label: "Commissions", href: "/admin/commissions", icon: "file", group: "Finance", requiredPermissions: [PERMISSIONS.COMMISSIONS_READ], contexts: C.ADMIN },
  { id: "admin-commission-plans", label: "Commission plans", href: "/admin/commission-plans", icon: "file", group: "Finance", requiredPermissions: [PERMISSIONS.COMMISSION_PLANS_READ], contexts: C.ADMIN },
  { id: "admin-earning-clearance-policy", label: "Earning clearance policy", href: "/admin/earning-clearance-policy", icon: "wallet", group: "Finance", requiredPermissions: [PERMISSIONS.COMMISSION_PLANS_READ], contexts: C.ADMIN },
  { id: "admin-advertising", label: "Advertising", href: "/admin/advertising", icon: "chart", group: "Growth programmes", requiredPermissions: [PERMISSIONS.ADVERTISING_READ], contexts: C.ADMIN },
  { id: "admin-promotions", label: "Coupons and promotions", href: "/admin/promotions", icon: "chart", group: "Growth programmes", requiredPermissions: [PERMISSIONS.PROMOTIONS_READ], contexts: C.ADMIN },
  { id: "admin-promoters", label: "Promoters", href: "/admin/promoters", icon: "people", group: "Growth programmes", requiredPermissions: [PERMISSIONS.PROMOTERS_READ], contexts: C.ADMIN },
  { id: "admin-developers", label: "Developers", href: "/admin/developers", icon: "key", group: "Platform", requiredPermissions: [PERMISSIONS.DEVELOPER_APPLICATION_READ], contexts: C.ADMIN },
  { id: "admin-emails", label: "Emails", href: "/admin/emails", icon: "file", group: "Platform", requiredPermissions: [PERMISSIONS.EMAILS_READ], contexts: C.ADMIN },
  { id: "admin-notifications", label: "Notifications", href: "/admin/notifications", icon: "bell", group: "Platform", requiredPermissions: [PERMISSIONS.NOTIFICATION_TEMPLATE_READ], contexts: C.ADMIN },
  { id: "admin-permissions", label: "Permissions", href: "/admin/permissions", icon: "shield", group: "Governance", requiredPermissions: [PERMISSIONS.EMPLOYEES_PERMISSIONS_MANAGE], contexts: C.ADMIN },
  { id: "admin-company-profile", label: "Company profile", href: "/admin/company-profile", icon: "briefcase", group: "Governance", requiredPermissions: [PERMISSIONS.COMPANY_SETTINGS_READ], contexts: C.ADMIN },
  { id: "admin-settings", label: "Settings", href: "/admin/settings", icon: "cog", group: "Governance", requiredPermissions: [PERMISSIONS.SETTINGS_READ], contexts: C.ADMIN },
  { id: "admin-activity", label: "Activity", href: "/admin/activity", icon: "activity", group: "Governance", requiredPermissions: [PERMISSIONS.ACTIVITY_READ], contexts: C.ADMIN },
  { id: "admin-reconciliation", label: "Reconciliation", href: "/admin/reconciliation", icon: "activity", group: "Command centre", requiredPermissions: [PERMISSIONS.PAYMENT_RECONCILIATION_READ], contexts: C.ADMIN },
  { id: "admin-reports", label: "Reports", href: "/admin/reports", icon: "file", group: "Operations", requiredPermissions: [PERMISSIONS.REPORT_DEFINITION_READ], contexts: C.ADMIN },
  { id: "admin-processors", label: "Processors", href: "/admin/processors", icon: "route", group: "Command centre", requiredPermissions: [PERMISSIONS.PROCESSORS_READ], contexts: C.ADMIN },
  { id: "admin-incidents", label: "Incidents", href: "/admin/incidents", icon: "shield", group: "Command centre", requiredPermissions: [PERMISSIONS.INCIDENTS_READ], contexts: C.ADMIN },
  { id: "admin-privacy-requests", label: "Privacy requests", href: "/admin/privacy-requests", icon: "shield", group: "Governance", requiredPermissions: [PERMISSIONS.PRIVACY_REQUESTS_READ], contexts: C.ADMIN },
  { id: "admin-provider-privacy", label: "Provider privacy", href: "/admin/provider-privacy", icon: "shield", group: "Governance", requiredPermissions: [PERMISSIONS.PROVIDER_PRIVACY_READ], contexts: C.ADMIN },
  { id: "admin-sensitive-data-classes", label: "Sensitive-data classes", href: "/admin/sensitive-data-classes", icon: "shield", group: "Governance", requiredPermissions: [PERMISSIONS.SENSITIVE_DATA_POLICY_READ], contexts: C.ADMIN },
  { id: "admin-retention-policies", label: "Retention policies", href: "/admin/retention-policies", icon: "shield", group: "Governance", requiredPermissions: [PERMISSIONS.RETENTION_POLICIES_READ], contexts: C.ADMIN },
  { id: "admin-legal-holds", label: "Legal holds", href: "/admin/legal-holds", icon: "shield", group: "Governance", requiredPermissions: [PERMISSIONS.LEGAL_HOLDS_READ], contexts: C.ADMIN },
  { id: "admin-legal-documents", label: "Legal documents", href: "/admin/legal-documents", icon: "book", group: "Governance", requiredPermissions: [PERMISSIONS.LEGAL_DOCUMENTS_READ], contexts: C.ADMIN },
];

export function isProtectedContextAvailableToRole(
  role: UserRole,
  context: ProtectedApplicationContext,
): boolean {
  return PROTECTED_CONTEXTS_BY_ROLE[role].includes(context);
}

/** Pure filter used after server permission resolution; it never serializes the source permission list. */
export function projectProtectedNavigation(
  context: ProtectedApplicationContext,
  effectivePermissionKeys: ReadonlySet<string>,
): ProtectedNavigationProjection {
  const visibleItems = PROTECTED_NAVIGATION_REGISTRY.filter(
    (item) =>
      item.contexts.includes(context) &&
      (!item.requiredPermissions || item.requiredPermissions.every((key) => effectivePermissionKeys.has(key))),
  );

  const groupOrder = Array.from(new Set(visibleItems.map((item) => item.group)));
  // Work-oriented hierarchy: review the network before administrative finance.
  // Stable and permission-aware: groups with no permitted destinations stay absent.
  if (context === "ADMIN" || context === "SUPER_ADMIN") {
    const priority = ["Command centre", "Operations", "People and network", "Finance", "Commerce", "Growth programmes", "Platform", "Governance"];
    groupOrder.sort((a, b) => {
      const aRank = priority.indexOf(a);
      const bRank = priority.indexOf(b);
      return (aRank < 0 ? priority.length : aRank) - (bRank < 0 ? priority.length : bRank);
    });
  }
  const groups = groupOrder.map((label) => ({
    id: label.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-"),
    label,
    items: visibleItems.filter((item) => item.group === label),
  }));

  return {
    groups,
    mobileNavigation: visibleItems
      .filter((item) => item.mobilePriority !== undefined)
      .sort((a, b) => (a.mobilePriority ?? Number.MAX_SAFE_INTEGER) - (b.mobilePriority ?? Number.MAX_SAFE_INTEGER)),
  };
}
