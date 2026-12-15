export const PARCEL_DIGITAL_PROFILE: "PARCEL_DIGITAL_V1";
export const PARCEL_DIGITAL_SCOPE_SENTINEL: "parcel_digital_v1";
export const PARCEL_DIGITAL_MANDATORY_CHECKS: readonly [
  "audit", "checkout", "commissions", "notifications", "retention", "parcel_digital_v1"
];
export const PARCEL_DIGITAL_EXCLUDED_CAPABILITIES: readonly [
  "ADVERTISING", "COD_DEPOSIT_AND_CASH", "DEVELOPER_API", "PAYSTACK_EFT",
  "PAYSTACK_REFUNDS_AND_TRANSFERS", "PROMOTERS", "PROMOTIONS", "STORE_CHECKOUT",
  "STORE_GO_LIVE_CERTIFICATION", "SUBSCRIPTIONS"
];
export const PARCEL_DIGITAL_ALLOWED_OPERATIONS: readonly [
  "PARCEL_CARD_CHECKOUT", "PARCEL_WALLET_CHECKOUT", "FUNDED_LIABILITY_RECOVERY"
];
export const CORE_REQUIRED_LAUNCH_SCOPE: readonly [
  "audit", "checkout", "cod", "commissions", "notifications", "retention", "store_operational_policy"
];
export const CORE_OPTIONAL_CAPABILITIES: readonly ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"];
export type LaunchProfileResolution =
  | Readonly<{
      launchProfile: "PARCEL_DIGITAL_V1";
      launchScopeVersion: number;
      allowedOperations: typeof PARCEL_DIGITAL_ALLOWED_OPERATIONS;
    }>
  | Readonly<{
      launchProfile: "CORE_PLATFORM";
      launchScopeVersion: null;
      allowedOperations: null;
    }>;
export function isParcelDigitalScope(scope: unknown): boolean;
export function resolveLaunchProfile(input: Readonly<{
  version?: unknown;
  scope: unknown;
  excludedCapabilities: unknown;
  policies: unknown;
}>): LaunchProfileResolution;
