import type { SafeProviderConfigurationState } from "@/lib/payments/providers/provider-config";

export type CapabilityStatus = "READY" | "BLOCKED_CONFIGURATION" | "BLOCKED_EXTERNAL_INPUT" | "BLOCKED_HUMAN_APPROVAL" | "BLOCKED_LIVE_ACCEPTANCE" | "DISABLED_BY_POLICY";
export type Capability = {
  key: string;
  status: CapabilityStatus;
  severity: "INFO" | "WARNING" | "BLOCKER";
  reasonCode: string;
  safeSummary: string;
  owner: "ENGINEERING" | "OPERATIONS" | "FINANCE" | "CLIENT" | "ADMIN_REVIEW";
  evidence?: Record<string, string | number | boolean | null | string[]>;
};

export const PRODUCTION_READINESS_CAPABILITY_ROUTES: Readonly<Record<string, { href: string; label: string }>> = {
  cod_policy: { href: "/admin/payment-policies", label: "Payment policies" },
  cod_remittance: { href: "/admin/cash-deposits", label: "Cash & banking" },
  approved_commission_plan: { href: "/admin/commission-plans", label: "Courier commission plan" },
  marketplace_commission_plan_coverage: { href: "/admin/commission-plans", label: "Marketplace store commission plans" },
  operational_coverage: { href: "/admin/regions", label: "Delivery coverage" },
  parcel_handling_policy: { href: "/admin/shipping-package-policies", label: "Parcel handling policy" },
  courier_services: { href: "/admin/pricing", label: "Courier pricing" },
  deferred_notification_routes: { href: "/admin/notifications/customer-orders", label: "Review deferred notifications" },
  notification_routes: { href: "/admin/notifications/customer-orders", label: "Review notification routes" },
  notification_domain_engineering: { href: "/admin/notifications/customer-orders", label: "Prepare and review missing notification routes" },
  vendor_onboarding_workflow_engineering: { href: "/admin/stores?status=CHECKOUT_BLOCKED", label: "Store certification cockpit" },
  notification_templates: { href: "/admin/notifications/customer-orders", label: "Review notification templates" },
  notification_recipient_policy: { href: "/admin/notifications/customer-orders", label: "Review recipient policies" },
  vendor_onboarding_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  driver_onboarding_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  driver_gps_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  pod_otp_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  payment_integration_workflow_engineering: { href: "/admin/payment-providers", label: "Provider diagnostics" },
  payment_integration_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  settlement_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  refund_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  payout_acceptance: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  current_ci_certification: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  production_deployment_sha_parity: { href: "/admin/production-readiness#acceptance-evidence", label: "Record acceptance" },
  payment_provider: { href: "/admin/payment-providers", label: "Provider diagnostics" },
};

export const PRODUCTION_READINESS_REPAIR_LINKS: readonly { label: string; href: string }[] = [
  { label: "Store repair cockpit", href: "/admin/stores?status=CHECKOUT_BLOCKED" },
  { label: "Driver onboarding", href: "/admin/drivers" },
  { label: "Commission plans", href: "/admin/commission-plans" },
  { label: "Provider diagnostics", href: "/admin/payment-providers" },
  { label: "Coverage & regions", href: "/admin/regions" },
  { label: "Courier pricing", href: "/admin/pricing" },
  { label: "Parcel handling policy", href: "/admin/shipping-package-policies" },
];

export function capability(key: string, status: CapabilityStatus, reasonCode: string, safeSummary: string, owner: Capability["owner"], evidence?: Capability["evidence"]): Capability {
  return { key, status, reasonCode, safeSummary, owner, severity: status === "READY" ? "INFO" : status === "DISABLED_BY_POLICY" ? "WARNING" : "BLOCKER", ...(evidence ? { evidence } : {}) };
}

export function configurationCapability(key: string, configured: boolean, summary: string, owner: Capability["owner"] = "OPERATIONS"): Capability {
  return capability(key, configured ? "READY" : "BLOCKED_CONFIGURATION", configured ? "CONFIGURED" : "CONFIGURATION_MISSING", summary, owner);
}

/** Configuration and commercial activation are separate gates. The latter is
 * still evaluated by the activation authority, capability matrix and evidence
 * register; this check must not require a public release to be active. */
export function paymentProviderConfigurationCapability(provider: SafeProviderConfigurationState): Capability {
  const configured = provider.configured && provider.environment === "production";
  return capability(
    "payment_provider",
    configured ? "READY" : "BLOCKED_CONFIGURATION",
    configured ? "CONFIGURED" : (provider.blockReason ?? "CONFIGURATION_MISSING"),
    configured
      ? "Live Paystack configuration is present. Public activation and release-bound payment acceptance are verified separately."
      : "A valid live Paystack configuration is required. Public activation is a separate release decision.",
    "FINANCE",
    { configured, active: provider.active, environment: provider.environment, activationBlockReason: provider.blockReason },
  );
}
