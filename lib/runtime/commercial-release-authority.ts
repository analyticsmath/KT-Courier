import { createHash } from "node:crypto";
import { digitalProfileDefinition, isScopedDigitalProfile, PARCEL_DIGITAL_EXCLUDED_CAPABILITIES } from "@/services/release-authority/src/launch-profiles.mjs";
import { resolveCommercialLaunchProfile, type CommercialLaunchProfile } from "@/lib/runtime/commercial-launch-profile";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import type { EnvironmentRecord } from "@/lib/runtime/commerce-switch";

export const RELEASE_AUTHORIZATION_MAX_LEASE_MS = 300_000;
export const RELEASE_AUTHORIZATION_MAX_OPERATING_WINDOW_MS = 90 * 24 * 60 * 60_000;
const SHA_HEX = /^[a-f0-9]{40}$/;
const DIGEST_HEX = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{7,199}$/;

export const ALL_OPTIONAL_PROGRAM_KEYS = ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"] as const;
export type OptionalProgramKey = (typeof ALL_OPTIONAL_PROGRAM_KEYS)[number];

export type LaunchScopeConfig = Readonly<{
  mode: "CORE_LAUNCH_V1" | "GOVERNED_EXPANDED_SCOPE_V1" | "PARCEL_DIGITAL_V1" | "MARKETPLACE_DIGITAL_V1" | "INVALID";
  includedOptionalPrograms: readonly OptionalProgramKey[];
  excludedCapabilities: readonly string[];
}>;

export function resolveGovernedLaunchScope(
  source: EnvironmentRecord = process.env,
  explicitIncluded?: readonly OptionalProgramKey[],
): LaunchScopeConfig {
  const profile = resolveCommercialLaunchProfile(source);
  if (isScopedDigitalProfile(profile) || profile === "INVALID") {
    return Object.freeze({
      mode: profile,
      includedOptionalPrograms: Object.freeze([]),
      excludedCapabilities: Object.freeze([...(digitalProfileDefinition(profile)?.excludedCapabilities ?? PARCEL_DIGITAL_EXCLUDED_CAPABILITIES)]),
    });
  }
  const rawIncluded = explicitIncluded ??
    (source.KT_COMMERCIAL_INCLUDED_OPTIONAL_PROGRAMS ?? "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((s): s is OptionalProgramKey =>
        (ALL_OPTIONAL_PROGRAM_KEYS as readonly string[]).includes(s),
      );
  const includedSet = new Set<OptionalProgramKey>(rawIncluded);
  const included = ALL_OPTIONAL_PROGRAM_KEYS.filter((k) => includedSet.has(k));
  const excluded = ALL_OPTIONAL_PROGRAM_KEYS.filter((k) => !includedSet.has(k));
  return Object.freeze({
    mode: included.length > 0 ? "GOVERNED_EXPANDED_SCOPE_V1" : "CORE_LAUNCH_V1",
    includedOptionalPrograms: Object.freeze(included),
    excludedCapabilities: Object.freeze(excluded),
  });
}

export type CommercialReleaseAuthorizationDeployments = Readonly<{
  vercel?: string | null;
  railwayWeb?: string | null;
  railwayOperations?: string | null;
  railwayQuery?: string | null;
  railwayReleaseAuthority?: string | null;
}>;

export type CommercialReleaseAuthorizationSnapshot = Readonly<{
  authorized: boolean;
  status: "RELEASE_AUTHORIZED" | "RELEASE_NOT_AUTHORIZED";
  reason: string;
  releaseSha: string | null;
  issuanceId: string | null;
  receiptId: string | null;
  runtimeConfigDigest: string | null;
  deployments: CommercialReleaseAuthorizationDeployments | null;
  authorizedAt: string | null;
  authorizationExpiresAt: string | null;
  verifiedAt: string | null;
  leaseExpiresAt: string | null;
  envelopeExpiresAt?: string | null;
  remainingMs?: number | null;
  renewalRecommended?: boolean;
  revoked?: boolean;
  launchProfile?: "CORE_PLATFORM" | "PARCEL_DIGITAL_V1" | "MARKETPLACE_DIGITAL_V1" | null;
  launchScopeVersion?: number | null;
  excludedCapabilities?: readonly string[] | null;
  allowedOperations?: readonly string[] | null;
  scopeDigest?: string | null;
}>;

export function resolveExpectedServerReleaseSha(
  source: EnvironmentRecord = process.env,
): string | null {
  const candidate = (source.RAILWAY_GIT_COMMIT_SHA ?? source.VERCEL_GIT_COMMIT_SHA ?? "")
    .trim()
    .toLowerCase();
  return SHA_HEX.test(candidate) ? candidate : null;
}

function normalizeSafeOrigin(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function nonSecretFingerprint(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "unset";
  return `set:${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}`;
}

export function computeLiveCommerceConfigDigest(
  source: EnvironmentRecord = process.env,
  options: Readonly<{ includedOptionalPrograms?: readonly OptionalProgramKey[] }> = {},
): string {
  const classification = classifyRuntimeEnvironment(source);
  const launchScope = resolveGovernedLaunchScope(source, options.includedOptionalPrograms);
  const canonicalPayload = {
    runtime: classification.runtime,
    runtimeValid: classification.isValid,
    databaseClassification: (source.KT_DATABASE_CLASSIFICATION ?? "").trim().toLowerCase(),
    paystackMode: (source.PAYSTACK_MODE ?? "").trim().toLowerCase(),
    paystackCredentialVersion: (source.PAYSTACK_CREDENTIAL_VERSION ?? "v1").trim(),
    paystackWebhookKeyFingerprint: nonSecretFingerprint(source.PAYSTACK_WEBHOOK_SIGNING_SECRET),
    paystackEftChannelApproved: source.PAYSTACK_EFT_CHANNEL_ENABLED === "true",
    withdrawalPayoutEnabled: source.WITHDRAWAL_PAYOUT_ENABLED === "true",
    temporarySandboxEnabled: source.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true",
    nextPublicAppUrl: normalizeSafeOrigin(source.NEXT_PUBLIC_APP_URL),
    paymentAppOrigin: normalizeSafeOrigin(source.PAYMENT_APP_ORIGIN),
    expectedAuditClassification: (source.KT_EXPECTED_AUDIT_CLASSIFICATION ?? "").trim().toLowerCase(),
    expectedAuditDatabase: (source.KT_EXPECTED_AUDIT_DATABASE ?? "").trim(),
    auditReadonlyConfigured: Boolean(source.KT_AUDIT_READONLY_DATABASE_URL?.trim()),
    launchScopeMode: launchScope.mode,
    includedOptionalPrograms: [...launchScope.includedOptionalPrograms],
    excludedCapabilities: [...launchScope.excludedCapabilities],
    policyVersions: {
      storeOrder: (source.KT_STORE_ORDER_POLICY_VERSION ?? "v1").trim(),
      commission: (source.KT_COMMISSION_PLAN_REVISION ?? "v1").trim(),
      cod: (source.KT_COD_POLICY_VERSION ?? "v1").trim(),
      retention: (source.KT_RETENTION_POLICY_VERSION ?? "v1").trim(),
    },
  };
  return createHash("sha256").update(JSON.stringify(canonicalPayload)).digest("hex");
}

function mapRailwayServiceKey(
  serviceName: string | undefined,
): keyof CommercialReleaseAuthorizationDeployments | null {
  const normalized = serviceName?.trim();
  if (normalized === "web") return "railwayWeb";
  if (normalized === "operations") return "railwayOperations";
  if (normalized === "query-storefront-categories") return "railwayQuery";
  if (normalized === "release-authority") return "railwayReleaseAuthority";
  return null;
}

export function validateCommercialReleaseAuthorizationSnapshot(
  snapshot: CommercialReleaseAuthorizationSnapshot | null | undefined,
  options: Readonly<{
    source?: EnvironmentRecord;
    now?: Date;
    expectedIssuanceId?: string;
    expectedReceiptId?: string;
  }> = {},
): Readonly<{ ok: boolean; reason: string | null }> {
  const source = options.source ?? process.env;
  const nowMs = (options.now ?? new Date()).getTime();

  if (!snapshot || typeof snapshot !== "object") {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_REQUIRED" };
  }
  if (snapshot.revoked === true || snapshot.reason === "RELEASE_AUTHORIZATION_REVOKED") {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_REVOKED" };
  }
  if (snapshot.authorized !== true || snapshot.status !== "RELEASE_AUTHORIZED") {
    return {
      ok: false,
      reason: snapshot.reason?.trim() || "RELEASE_AUTHORIZATION_REQUIRED",
    };
  }

  const releaseSha = typeof snapshot.releaseSha === "string" ? snapshot.releaseSha.trim().toLowerCase() : "";
  if (!SHA_HEX.test(releaseSha)) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_SHA_MISMATCH" };
  }
  const serverSha = resolveExpectedServerReleaseSha(source);
  const classificationPre = classifyRuntimeEnvironment(source);
  if (classificationPre.runtime === "production" && !serverSha) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_SHA_MISMATCH" };
  }
  if (serverSha && releaseSha !== serverSha) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_SHA_MISMATCH" };
  }

  const issuanceId = typeof snapshot.issuanceId === "string" ? snapshot.issuanceId.trim() : "";
  const receiptId = typeof snapshot.receiptId === "string" ? snapshot.receiptId.trim() : "";
  if (!SAFE_ID.test(issuanceId) || issuanceId.length < 16 || !SAFE_ID.test(receiptId) || !receiptId.startsWith("rcpt_")) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_REPLAYED" };
  }
  if (options.expectedIssuanceId && issuanceId !== options.expectedIssuanceId) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_REPLAYED" };
  }
  if (options.expectedReceiptId && receiptId !== options.expectedReceiptId) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_REPLAYED" };
  }

  const authorizedMs = Date.parse(snapshot.authorizedAt ?? "");
  const authExpiresMs = Date.parse(snapshot.authorizationExpiresAt ?? "");
  const verifiedMs = Date.parse(snapshot.verifiedAt ?? "");
  const leaseExpiresMs = Date.parse(snapshot.leaseExpiresAt ?? "");
  if (
    !Number.isFinite(authorizedMs) ||
    !Number.isFinite(authExpiresMs) ||
    !Number.isFinite(verifiedMs) ||
    !Number.isFinite(leaseExpiresMs) ||
    authorizedMs > nowMs + 60_000 ||
    authExpiresMs <= nowMs ||
    authExpiresMs - authorizedMs > RELEASE_AUTHORIZATION_MAX_OPERATING_WINDOW_MS ||
    leaseExpiresMs <= nowMs ||
    leaseExpiresMs <= verifiedMs ||
    leaseExpiresMs - verifiedMs > RELEASE_AUTHORIZATION_MAX_LEASE_MS
  ) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_EXPIRED" };
  }

  const classification = classifyRuntimeEnvironment(source);
  const paystackMode = (source.PAYSTACK_MODE ?? "").trim().toLowerCase();
  const dbClass = (source.KT_DATABASE_CLASSIFICATION ?? "").trim().toLowerCase();
  if (
    !classification.isValid ||
    classification.runtime !== "production" ||
    paystackMode !== "live" ||
    dbClass !== "production" ||
    source.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true"
  ) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH" };
  }

  const expectedProfile: CommercialLaunchProfile = resolveCommercialLaunchProfile(source);
  if (expectedProfile === "INVALID") {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" };
  }
  if (isScopedDigitalProfile(expectedProfile)) {
    const operations = snapshot.allowedOperations;
    const expectedOperations = [...digitalProfileDefinition(expectedProfile).allowedOperations].sort();
    if (snapshot.launchProfile !== expectedProfile ||
      !Number.isSafeInteger(snapshot.launchScopeVersion) || (snapshot.launchScopeVersion ?? 0) < 1 ||
      !Array.isArray(operations) || operations.length !== expectedOperations.length ||
      [...operations].sort().some((operation, index) => operation !== expectedOperations[index]) ||
      !DIGEST_HEX.test(snapshot.scopeDigest ?? "")) {
      return { ok: false, reason: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" };
    }
  } else if (snapshot.launchProfile && snapshot.launchProfile !== "CORE_PLATFORM") {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" };
  } else if (snapshot.launchScopeVersion != null &&
    (!Number.isSafeInteger(snapshot.launchScopeVersion) || snapshot.launchScopeVersion < 1 ||
     !Array.isArray(snapshot.excludedCapabilities) || !DIGEST_HEX.test(snapshot.scopeDigest ?? ""))) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" };
  }

  const expectedDigest = computeLiveCommerceConfigDigest(source);
  const snapshotDigest = typeof snapshot.runtimeConfigDigest === "string"
    ? snapshot.runtimeConfigDigest.trim().toLowerCase()
    : "";
  if (!DIGEST_HEX.test(snapshotDigest) || snapshotDigest !== expectedDigest) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH" };
  }

  if (classification.runtime === "production" && !snapshot.deployments) {
    return { ok: false, reason: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH" };
  }

  const activeRailwayDeploymentId = source.RAILWAY_DEPLOYMENT_ID?.trim();
  const serviceKey = mapRailwayServiceKey(source.RAILWAY_SERVICE_NAME);
  if (activeRailwayDeploymentId && serviceKey) {
    const authorizedDeploymentId = snapshot.deployments?.[serviceKey];
    if (typeof authorizedDeploymentId !== "string" || !authorizedDeploymentId || authorizedDeploymentId !== activeRailwayDeploymentId) {
      return { ok: false, reason: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH" };
    }
  }
  const activeVercelDeploymentId = source.VERCEL_DEPLOYMENT_ID?.trim();
  if (activeVercelDeploymentId) {
    const authorizedVercelId = snapshot.deployments?.vercel;
    if (typeof authorizedVercelId !== "string" || !authorizedVercelId || authorizedVercelId !== activeVercelDeploymentId) {
      return { ok: false, reason: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH" };
    }
  }

  return { ok: true, reason: null };
}
