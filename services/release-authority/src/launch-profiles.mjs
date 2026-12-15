/** Signed launch profiles. This module contains no runtime credentials or
 * activation side effects and is shared by the app, authority and release CLI. */
export const PARCEL_DIGITAL_PROFILE = "PARCEL_DIGITAL_V1";
export const PARCEL_DIGITAL_SCOPE_SENTINEL = "parcel_digital_v1";
export const PARCEL_DIGITAL_MANDATORY_CHECKS = Object.freeze([
  "audit", "checkout", "commissions", "notifications", "retention", "parcel_digital_v1",
]);
export const PARCEL_DIGITAL_EXCLUDED_CAPABILITIES = Object.freeze([
  "ADVERTISING",
  "COD_DEPOSIT_AND_CASH",
  "DEVELOPER_API",
  "PAYSTACK_EFT",
  "PAYSTACK_REFUNDS_AND_TRANSFERS",
  "PROMOTERS",
  "PROMOTIONS",
  "STORE_CHECKOUT",
  "STORE_GO_LIVE_CERTIFICATION",
  "SUBSCRIPTIONS",
]);
export const PARCEL_DIGITAL_ALLOWED_OPERATIONS = Object.freeze([
  "PARCEL_CARD_CHECKOUT", "PARCEL_WALLET_CHECKOUT", "FUNDED_LIABILITY_RECOVERY",
]);
export const CORE_REQUIRED_LAUNCH_SCOPE = Object.freeze([
  "audit", "checkout", "cod", "commissions", "notifications", "retention", "store_operational_policy",
]);
export const CORE_OPTIONAL_CAPABILITIES = Object.freeze(["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"]);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;

function invalid(message) {
  throw Object.assign(new Error(message), { code: "SCOPE_OR_POLICY_MISMATCH", status: 409 });
}

function validList(value) {
  return Array.isArray(value) && new Set(value).size === value.length &&
    value.every(item => typeof item === "string" && SAFE_ID.test(item));
}

function sameMembers(actual, expected) {
  return actual.length === expected.length && expected.every(item => actual.includes(item));
}

export function isParcelDigitalScope(scope) {
  return Array.isArray(scope) && scope.includes(PARCEL_DIGITAL_SCOPE_SENTINEL);
}

/** Missing sentinel retains the full core checks. A narrow launch is never
 * inferred from missing evidence, failed capabilities or an exclusion alone. */
export function resolveLaunchProfile({ version = 3, scope, excludedCapabilities, policies }) {
  if (!validList(scope) || scope.length === 0 || !validList(excludedCapabilities) ||
      !policies || typeof policies !== "object" || Array.isArray(policies) ||
      !Object.entries(policies).every(([key, value]) =>
        SAFE_ID.test(key) && typeof value === "string" && SAFE_ID.test(value))) {
    return invalid("Launch scope, exclusions or policy references are malformed.");
  }
  if (isParcelDigitalScope(scope)) {
    if (version !== 3 || !sameMembers(scope, PARCEL_DIGITAL_MANDATORY_CHECKS) ||
        !sameMembers(excludedCapabilities, PARCEL_DIGITAL_EXCLUDED_CAPABILITIES)) {
      return invalid("Parcel launch requires its exact signed v3 checks and exclusions.");
    }
    if (!Object.hasOwn(policies, "commission") || !Object.hasOwn(policies, "retention") ||
        !Object.hasOwn(policies, "launch_scope")) {
      return invalid("Parcel launch requires commission, retention and approved launch-scope references.");
    }
    const reference = policies.launch_scope;
    const match = /^commercial_launch_scope:([1-9]\d*)$/.exec(reference);
    const launchScopeVersion = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(launchScopeVersion) || launchScopeVersion < 1) {
      return invalid("Parcel launch requires a canonical positive approved launch-scope version.");
    }
    return Object.freeze({
      launchProfile: PARCEL_DIGITAL_PROFILE,
      launchScopeVersion,
      allowedOperations: PARCEL_DIGITAL_ALLOWED_OPERATIONS,
    });
  }
  if (!CORE_REQUIRED_LAUNCH_SCOPE.every(check => scope.includes(check)) ||
      !excludedCapabilities.every(capability => CORE_OPTIONAL_CAPABILITIES.includes(capability)) ||
      !["cod", "commission", "retention"].every(key => Object.hasOwn(policies, key))) {
    return invalid("Core launch must preserve its full checks and governed optional exclusions.");
  }
  return Object.freeze({
    launchProfile: "CORE_PLATFORM",
    launchScopeVersion: null,
    allowedOperations: null,
  });
}
