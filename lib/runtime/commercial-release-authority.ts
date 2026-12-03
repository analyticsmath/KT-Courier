import { createHash } from "node:crypto";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import type { EnvironmentRecord } from "@/lib/runtime/commerce-switch";

export const RELEASE_AUTHORIZATION_MAX_LEASE_MS = 300_000;
const SHA_HEX = /^[a-f0-9]{40}$/;
const DIGEST_HEX = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{7,199}$/;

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
  revoked?: boolean;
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

export function computeLiveCommerceConfigDigest(
  source: EnvironmentRecord = process.env,
): string {
  const classification = classifyRuntimeEnvironment(source);
  const canonicalPayload = {
    runtime: classification.runtime,
    runtimeValid: classification.isValid,
    databaseClassification: (source.KT_DATABASE_CLASSIFICATION ?? "").trim().toLowerCase(),
    paystackMode: (source.PAYSTACK_MODE ?? "").trim().toLowerCase(),
    paystackCredentialVersion: (source.PAYSTACK_CREDENTIAL_VERSION ?? "v1").trim(),
    temporarySandboxEnabled: source.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true",
    nextPublicAppUrl: normalizeSafeOrigin(source.NEXT_PUBLIC_APP_URL),
    paymentAppOrigin: normalizeSafeOrigin(source.PAYMENT_APP_ORIGIN),
    expectedAuditClassification: (source.KT_EXPECTED_AUDIT_CLASSIFICATION ?? "").trim().toLowerCase(),
    expectedAuditDatabase: (source.KT_EXPECTED_AUDIT_DATABASE ?? "").trim(),
    excludedCapabilities: ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"],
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

  const expectedDigest = computeLiveCommerceConfigDigest(source);
  const snapshotDigest = typeof snapshot.runtimeConfigDigest === "string"
    ? snapshot.runtimeConfigDigest.trim().toLowerCase()
    : "";
  if (snapshot.runtimeConfigDigest !== null) {
    if (!DIGEST_HEX.test(snapshotDigest) || snapshotDigest !== expectedDigest) {
      return { ok: false, reason: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH" };
    }
  }

  const activeDeploymentId = source.RAILWAY_DEPLOYMENT_ID?.trim();
  const serviceKey = mapRailwayServiceKey(source.RAILWAY_SERVICE_NAME);
  if (activeDeploymentId && serviceKey && snapshot.deployments) {
    const authorizedDeploymentId = snapshot.deployments[serviceKey];
    if (typeof authorizedDeploymentId === "string" && authorizedDeploymentId !== activeDeploymentId) {
      return { ok: false, reason: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH" };
    }
  }

  return { ok: true, reason: null };
}
