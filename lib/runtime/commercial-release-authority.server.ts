import { assertSafeRemoteUrl } from "@/lib/security/safe-remote-url";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { resolveCommerceSwitch, type EnvironmentRecord } from "@/lib/runtime/commerce-switch";
import {
  evaluateCommerceActivation,
  type CommerceActivation,
  type CommerceActivationPolicyContext,
} from "@/lib/runtime/commerce-activation";
import {
  isDisposableBrowserValidationAllowed,
  isLocalCheckoutValidationAllowed,
  isLocalFullFlowAllowed,
} from "@/lib/testing/safe-postgres-validator";
import {
  computeLiveCommerceConfigDigest,
  resolveExpectedServerReleaseSha,
  validateCommercialReleaseAuthorizationSnapshot,
  type CommercialReleaseAuthorizationSnapshot,
} from "@/lib/runtime/commercial-release-authority";

const DEFAULT_CACHE_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 4_000;

type CachedEntry = {
  snapshot: CommercialReleaseAuthorizationSnapshot;
  validUntilMs: number;
};

const authorityCache = new Map<string, CachedEntry>();

export function clearCommercialReleaseAuthorityCache(): void {
  authorityCache.clear();
}

function unAuthorizedSnapshot(
  reason: string,
  releaseSha: string | null,
  extras: Partial<CommercialReleaseAuthorizationSnapshot> = {},
): CommercialReleaseAuthorizationSnapshot {
  return Object.freeze({
    authorized: false,
    status: "RELEASE_NOT_AUTHORIZED",
    reason,
    releaseSha,
    issuanceId: null,
    receiptId: null,
    runtimeConfigDigest: null,
    deployments: null,
    authorizedAt: null,
    authorizationExpiresAt: null,
    verifiedAt: null,
    leaseExpiresAt: null,
    revoked: false,
    ...extras,
  });
}

function deriveAuthorizationVerifyUrl(parityVerifierUrl: string): string {
  const parsed = new URL(parityVerifierUrl);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path.endsWith("/parity/verify")) {
    parsed.pathname = path.replace(/\/parity\/verify$/, "/authorizations/verify");
  } else if (path.endsWith("/v1/release-authority")) {
    parsed.pathname = `${path}/authorizations/verify`;
  } else {
    parsed.pathname = "/v1/release-authority/authorizations/verify";
  }
  return parsed.toString();
}

function resolveAllowedVerifierHosts(source: EnvironmentRecord): Set<string> {
  return new Set(
    (source.KT_PARITY_VERIFIER_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
}

function buildExpectedDeploymentBinding(source: EnvironmentRecord): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const deploymentId = source.RAILWAY_DEPLOYMENT_ID?.trim();
  const serviceName = source.RAILWAY_SERVICE_NAME?.trim();
  if (deploymentId && serviceName) {
    if (serviceName === "web") out.railwayWeb = deploymentId;
    if (serviceName === "operations") out.railwayOperations = deploymentId;
    if (serviceName === "query-storefront-categories") out.railwayQuery = deploymentId;
    if (serviceName === "release-authority") out.railwayReleaseAuthority = deploymentId;
  }
  const vercelDeploymentId = source.VERCEL_DEPLOYMENT_ID?.trim();
  if (vercelDeploymentId) {
    out.vercel = vercelDeploymentId;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function resolveVerifiedCommercialReleaseAuthorization(
  options: Readonly<{
    env?: EnvironmentRecord;
    releaseSha?: string | null;
    bypassCache?: boolean;
    allowLoopbackForTest?: boolean;
    now?: Date;
    fetchImpl?: typeof fetch;
  }> = {},
): Promise<CommercialReleaseAuthorizationSnapshot> {
  const env = options.env ?? process.env;
  const nowDate = options.now ?? new Date();
  const nowMs = nowDate.getTime();
  const releaseSha = (options.releaseSha ?? resolveExpectedServerReleaseSha(env))?.trim().toLowerCase() ?? null;
  if (!releaseSha) {
    return unAuthorizedSnapshot("RELEASE_AUTHORIZATION_SHA_MISMATCH", null);
  }

  const rawVerifierUrl = env.KT_PARITY_VERIFIER_URL?.trim() ?? "";
  const token = env.KT_PARITY_VERIFIER_TOKEN?.trim() ?? "";
  if (!rawVerifierUrl || token.length < 16) {
    return unAuthorizedSnapshot("RELEASE_AUTHORITY_UNREACHABLE", releaseSha);
  }

  const verifyUrl = deriveAuthorizationVerifyUrl(rawVerifierUrl);
  let safeUrl: URL;
  try {
    safeUrl = await assertSafeRemoteUrl(verifyUrl, {
      allowedHosts: resolveAllowedVerifierHosts(env),
      allowLoopbackForTest: options.allowLoopbackForTest,
    });
  } catch {
    return unAuthorizedSnapshot("RELEASE_AUTHORITY_UNREACHABLE", releaseSha);
  }

  const runtimeConfigDigest = computeLiveCommerceConfigDigest(env);
  const expectedDeployments = buildExpectedDeploymentBinding(env);
  const cacheKey = `${safeUrl.toString()}|${releaseSha}|${runtimeConfigDigest}|${JSON.stringify(expectedDeployments ?? {})}`;

  if (!options.bypassCache) {
    const cached = authorityCache.get(cacheKey);
    if (cached && nowMs < cached.validUntilMs) {
      const check = validateCommercialReleaseAuthorizationSnapshot(cached.snapshot, {
        source: env,
        now: nowDate,
      });
      if (check.ok) {
        return cached.snapshot;
      }
      authorityCache.delete(cacheKey);
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(safeUrl.toString(), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        releaseSha,
        runtimeConfigDigest,
        ...(expectedDeployments ? { expectedDeployments } : {}),
      }),
    });
  } catch {
    authorityCache.delete(cacheKey);
    return unAuthorizedSnapshot("RELEASE_AUTHORITY_UNREACHABLE", releaseSha);
  }

  let body: Record<string, unknown> | null = null;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    authorityCache.delete(cacheKey);
    return unAuthorizedSnapshot("RELEASE_AUTHORITY_UNREACHABLE", releaseSha);
  }

  if (response.status === 401 || response.status === 403) {
    authorityCache.delete(cacheKey);
    return unAuthorizedSnapshot("RELEASE_AUTHORITY_UNAUTHORIZED", releaseSha);
  }

  if (!response.ok) {
    authorityCache.delete(cacheKey);
    const serverCode = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : null;
    if (response.status >= 500 || !serverCode) {
      return unAuthorizedSnapshot("RELEASE_AUTHORITY_UNREACHABLE", releaseSha);
    }
    return unAuthorizedSnapshot(serverCode, releaseSha, {
      revoked: serverCode === "RELEASE_AUTHORIZATION_REVOKED",
    });
  }

  const candidate: CommercialReleaseAuthorizationSnapshot = Object.freeze({
    authorized: body?.authorized === true,
    status: body?.status === "RELEASE_AUTHORIZED" ? "RELEASE_AUTHORIZED" : "RELEASE_NOT_AUTHORIZED",
    reason: typeof body?.reason === "string" ? body.reason : "RELEASE_AUTHORIZATION_REQUIRED",
    releaseSha: typeof body?.releaseSha === "string" ? body.releaseSha : null,
    issuanceId: typeof body?.issuanceId === "string" ? body.issuanceId : null,
    receiptId: typeof body?.receiptId === "string" ? body.receiptId : null,
    runtimeConfigDigest:
      body?.runtimeConfigDigest === null
        ? null
        : typeof body?.runtimeConfigDigest === "string"
          ? body.runtimeConfigDigest
          : undefined as unknown as null,
    deployments:
      body?.deployments && typeof body.deployments === "object"
        ? (body.deployments as CommercialReleaseAuthorizationSnapshot["deployments"])
        : null,
    authorizedAt: typeof body?.authorizedAt === "string" ? body.authorizedAt : null,
    authorizationExpiresAt: typeof body?.authorizationExpiresAt === "string" ? body.authorizationExpiresAt : null,
    verifiedAt: typeof body?.verifiedAt === "string" ? body.verifiedAt : null,
    leaseExpiresAt: typeof body?.leaseExpiresAt === "string" ? body.leaseExpiresAt : null,
    envelopeExpiresAt: typeof body?.envelopeExpiresAt === "string" ? body.envelopeExpiresAt : null,
    remainingMs: typeof body?.remainingMs === "number" ? body.remainingMs : null,
    renewalRecommended: body?.renewalRecommended === true,
    revoked: body?.revoked === true,
  });

  const validation = validateCommercialReleaseAuthorizationSnapshot(candidate, {
    source: env,
    now: nowDate,
  });
  if (!validation.ok) {
    authorityCache.delete(cacheKey);
    return unAuthorizedSnapshot(validation.reason ?? "RELEASE_AUTHORIZATION_REQUIRED", releaseSha, {
      issuanceId: candidate.issuanceId,
      receiptId: candidate.receiptId,
      revoked: validation.reason === "RELEASE_AUTHORIZATION_REVOKED",
    });
  }

  const leaseMs = Date.parse(candidate.leaseExpiresAt ?? "");
  const validUntilMs = Math.min(nowMs + DEFAULT_CACHE_TTL_MS, Number.isFinite(leaseMs) ? leaseMs : nowMs);
  if (!options.bypassCache && validUntilMs > nowMs) {
    authorityCache.set(cacheKey, { snapshot: candidate, validUntilMs });
  }
  return candidate;
}

export async function evaluateLiveCommerceActivation(
  source: EnvironmentRecord = process.env,
  context: CommerceActivationPolicyContext &
    Readonly<{
      bypassCache?: boolean;
      allowLoopbackForTest?: boolean;
      fetchImpl?: typeof fetch;
    }> = {},
): Promise<CommerceActivation> {
  const switchState = resolveCommerceSwitch(source);
  const classification = classifyRuntimeEnvironment(source);
  const localBypass =
    isLocalFullFlowAllowed(source as NodeJS.ProcessEnv) ||
    isDisposableBrowserValidationAllowed(source as NodeJS.ProcessEnv) ||
    isLocalCheckoutValidationAllowed(source as NodeJS.ProcessEnv);
  const tempSandboxRequested = source.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true";

  // Emergency shutoff (KT_COMMERCE_ENABLED=false) and non-production runtimes
  // never wait on external network calls to block public checkout.
  if (
    !switchState.globalRequested ||
    !classification.isValid ||
    classification.runtime !== "production" ||
    localBypass ||
    tempSandboxRequested ||
    context.controlledAcceptanceApproved === true
  ) {
    return evaluateCommerceActivation(source, context);
  }

  let governedControlPaused = context.governedControlPaused;
  if (governedControlPaused === undefined) {
    try {
      const { prisma } = await import("@/lib/db/prisma");
      const ctrl = typeof prisma?.systemSetting?.findUnique === "function"
        ? await prisma.systemSetting.findUnique({ where: { key: "kt_commercial_activation_control" }, select: { value: true } }).catch(() => null)
        : null;
      const val = ctrl?.value as { state?: unknown } | null;
      governedControlPaused = val?.state === "PAUSED";
    } catch {
      governedControlPaused = false;
    }
  }

  if (governedControlPaused) {
    return evaluateCommerceActivation(source, {
      ...context,
      governedControlPaused: true,
    });
  }

  const releaseAuthorization =
    context.releaseAuthorization ??
    (await resolveVerifiedCommercialReleaseAuthorization({
      env: source,
      bypassCache: context.bypassCache,
      allowLoopbackForTest: context.allowLoopbackForTest,
      now: context.now,
      fetchImpl: context.fetchImpl,
    }));

  return evaluateCommerceActivation(source, {
    ...context,
    governedControlPaused: false,
    releaseAuthorization,
  });
}

export async function resolvePublicCheckoutSurfaceContext(
  userId: string | null | undefined,
  source: EnvironmentRecord = process.env,
) {
  const switchState = resolveCommerceSwitch(source);
  const classification = classifyRuntimeEnvironment(source);
  const localBypass =
    isLocalFullFlowAllowed(source as NodeJS.ProcessEnv) ||
    isDisposableBrowserValidationAllowed(source as NodeJS.ProcessEnv) ||
    isLocalCheckoutValidationAllowed(source as NodeJS.ProcessEnv);

  const releaseAuthorization =
    switchState.globalRequested &&
    classification.isValid &&
    classification.runtime === "production" &&
    !localBypass
      ? await resolveVerifiedCommercialReleaseAuthorization({ env: source }).catch(() => null)
      : null;

  let controlledAccess: { eligible: boolean; remainingOrders: number } | null = null;
  if (userId) {
    const { evaluateControlledAcceptanceAccess } = await import(
      "@/lib/payments/controlled-acceptance.service"
    );
    const access = await evaluateControlledAcceptanceAccess({ userId }, { env: source }).catch(
      () => null,
    );
    if (access?.eligible) {
      controlledAccess = {
        eligible: true,
        remainingOrders: access.remainingOrders,
      };
    }
  }

  return { releaseAuthorization, controlledAccess };
}
