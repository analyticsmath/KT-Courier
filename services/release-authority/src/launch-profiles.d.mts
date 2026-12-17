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
export const MARKETPLACE_DIGITAL_PROFILE: "MARKETPLACE_DIGITAL_V1";
export const MARKETPLACE_DIGITAL_SCOPE_SENTINEL: "marketplace_digital_v1";
export const MARKETPLACE_DIGITAL_MANDATORY_CHECKS: readonly ["audit", "checkout", "commissions", "notifications", "retention", "store_operational_policy", "marketplace_digital_v1"];
export const MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES: readonly ["ADVERTISING", "COD_DEPOSIT_AND_CASH", "DEVELOPER_API", "PAYSTACK_EFT", "PAYSTACK_REFUNDS_AND_TRANSFERS", "PROMOTERS", "PROMOTIONS", "SUBSCRIPTIONS"];
export const MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS: readonly ["PARCEL_CARD_CHECKOUT", "PARCEL_WALLET_CHECKOUT", "FUNDED_LIABILITY_RECOVERY", "MARKETPLACE_CHECKOUT"];
export type ScopedDigitalProfile = typeof PARCEL_DIGITAL_PROFILE | typeof MARKETPLACE_DIGITAL_PROFILE;
export function isScopedDigitalProfile(profile: unknown): profile is ScopedDigitalProfile;
export function isScopedDigitalScope(scope: unknown): boolean;
export type DigitalProfileDefinition = Readonly<{
  mandatoryChecks: typeof PARCEL_DIGITAL_MANDATORY_CHECKS | typeof MARKETPLACE_DIGITAL_MANDATORY_CHECKS;
  excludedCapabilities: typeof PARCEL_DIGITAL_EXCLUDED_CAPABILITIES | typeof MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES;
  allowedOperations: typeof PARCEL_DIGITAL_ALLOWED_OPERATIONS | typeof MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS;
}>;
export function digitalProfileDefinition(profile: ScopedDigitalProfile): DigitalProfileDefinition;
export function digitalProfileDefinition(profile: unknown): DigitalProfileDefinition | null;
export const CORE_REQUIRED_LAUNCH_SCOPE: readonly [
  "audit", "checkout", "cod", "commissions", "notifications", "retention", "store_operational_policy"
];
export const CORE_OPTIONAL_CAPABILITIES: readonly ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"];
export type LaunchProfileResolution =
  | Readonly<{
      launchProfile: ScopedDigitalProfile;
      launchScopeVersion: number;
      allowedOperations: typeof PARCEL_DIGITAL_ALLOWED_OPERATIONS | typeof MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS;
    }>
  | Readonly<{
      launchProfile: "CORE_PLATFORM";
      launchScopeVersion: number | null;
      allowedOperations: null;
    }>;
export function isParcelDigitalScope(scope: unknown): boolean;
export function resolveLaunchProfile(input: Readonly<{
  version?: unknown;
  scope: unknown;
  excludedCapabilities: unknown;
  policies: unknown;
}>): LaunchProfileResolution;
