import { PARCEL_DIGITAL_EXCLUDED_CAPABILITIES } from "@/services/release-authority/src/launch-profiles.mjs";
import type { CapabilityMatrixEntry, CapabilityMatrixKey } from "@/lib/production-readiness/capability-matrix.service";
import type { Capability } from "@/lib/production-readiness/contracts";

export const EXCLUDED_CAPABILITY_MATRIX_KEYS = new Set<CapabilityMatrixKey>([
  "ADVERTISING",
  "PROMOTERS",
  "SUBSCRIPTIONS",
]);

export function resolveExcludedCapabilityMatrixKeys(
  excluded?: readonly string[] | null,
): Set<CapabilityMatrixKey> {
  if (!excluded) {
    return new Set(EXCLUDED_CAPABILITY_MATRIX_KEYS);
  }
  return new Set(
    excluded.filter((item): item is CapabilityMatrixKey =>
      (PARCEL_DIGITAL_EXCLUDED_CAPABILITIES as readonly string[]).includes(item),
    ),
  );
}

/** These deferred rows remain visible as blockers in the full-platform report. */
export const PARCEL_DIGITAL_DEFERRED_REGISTER_KEYS: ReadonlySet<string> = new Set([
  "marketplace_commission_plan_coverage",
  "marketplace_delivery_fee_matrix",
  "vendor_onboarding_acceptance",
  "vendor_onboarding_workflow_engineering",
  "cod_policy",
  "cod_remittance",
  "payout_acceptance",
  "payout_workflow_engineering",
]);

/** Never defer seller, store or marketplace readiness for the combined digital scope. */
export const MARKETPLACE_DIGITAL_DEFERRED_REGISTER_KEYS: ReadonlySet<string> = new Set([
  "cod_policy", "cod_remittance", "payout_acceptance", "payout_workflow_engineering",
]);

export type MatrixReconciliationSummary = Readonly<{
  overallStatus: "READY" | "BLOCKED";
  registerReady: boolean;
  inScopeMatrixBlockers: readonly CapabilityMatrixKey[];
  excludedCapabilities: readonly CapabilityMatrixKey[];
  inScopeRegisterBlockers?: readonly string[];
  deferredRegisterChecks?: readonly string[];
  fullPlatformStatus?: "READY" | "BLOCKED";
  fullPlatformRegisterBlockers?: readonly string[];
  fullPlatformMatrixBlockers?: readonly CapabilityMatrixKey[];
}>;

export function reconcileBoardWithCapabilityMatrix(
  entries: readonly Capability[],
  capabilityMatrix: readonly CapabilityMatrixEntry[],
  excludedKeys: ReadonlySet<CapabilityMatrixKey> = EXCLUDED_CAPABILITY_MATRIX_KEYS,
  deferredRegisterKeys: ReadonlySet<string> = new Set(),
): MatrixReconciliationSummary {
  const fullPlatformRegisterBlockers = entries.filter(e => e.status !== "READY" && e.status !== "DISABLED_BY_POLICY").map(e => e.key).sort();
  const inScopeRegisterBlockers = fullPlatformRegisterBlockers.filter(key => !deferredRegisterKeys.has(key));
  const registerReady = inScopeRegisterBlockers.length === 0;
  const fullPlatformMatrixBlockers = capabilityMatrix.filter(item => !item.eligibleForLiveUse).map(item => item.key).sort();
  const excludedCapabilities = capabilityMatrix
    .filter((item) => excludedKeys.has(item.key))
    .map((item) => item.key)
    .sort();
  const inScopeMatrixBlockers = capabilityMatrix
    .filter((item) => !excludedKeys.has(item.key) && !item.eligibleForLiveUse)
    .map((item) => item.key)
    .sort();

  const overallStatus = registerReady && inScopeMatrixBlockers.length === 0 ? "READY" : "BLOCKED";
  return Object.freeze({
    overallStatus,
    registerReady,
    inScopeMatrixBlockers: Object.freeze(inScopeMatrixBlockers),
    excludedCapabilities: Object.freeze(excludedCapabilities),
    inScopeRegisterBlockers: Object.freeze(inScopeRegisterBlockers),
    deferredRegisterChecks: Object.freeze(entries.filter(entry => deferredRegisterKeys.has(entry.key)).map(entry => entry.key).sort()),
    fullPlatformStatus: fullPlatformRegisterBlockers.length === 0 && fullPlatformMatrixBlockers.length === 0 ? "READY" : "BLOCKED",
    fullPlatformRegisterBlockers: Object.freeze(fullPlatformRegisterBlockers),
    fullPlatformMatrixBlockers: Object.freeze(fullPlatformMatrixBlockers),
  });
}
