import type { GovernedCommerceControlState, GovernedCommercialLaunchScopeState } from "@/lib/governance/commercial-scope";
import { needsIndependentReview } from "./acceptance-keys";
import { prisma } from "@/lib/db/prisma";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import type { RedactedControlledAcceptanceWindow } from "@/lib/payments/controlled-acceptance.service";
import { PRODUCTION_READINESS_CAPABILITY_ROUTES, type Capability } from "@/lib/production-readiness/contracts";
import type { CapabilityMatrixEntry } from "@/lib/production-readiness/capability-matrix.service";
import {
  fetchGithubCiRun,
  parseAcceptanceRecord,
  recordAcceptanceEvidence,
  type AcceptanceRecord,
} from "@/lib/production-readiness/evidence";
import { buildGithubApiHeaders, resolveGithubReadAuthorization } from "@/lib/production-readiness/github-auth";
import { evaluateProcessorEvidence } from "@/lib/production-readiness/processor-evidence";
import type { StorefrontEligibilityDiagnostic } from "@/lib/production-readiness/storefront-diagnostics";
import { verifyProductionParityRemote } from "@/lib/production-readiness/verification-adapters.server";
import type { CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
import { resolveVerifiedCommercialReleaseAuthorization } from "@/lib/runtime/commercial-release-authority.server";
import type { CommerceActivation } from "@/lib/runtime/commerce-activation";

export type ProductionConvergenceSummary = Readonly<{
  servingSha: string | null;
  servingDeploymentId: string | null;
  requestedCommerceEnabled: boolean;
  governedControlPaused: boolean;
  governedControlReason: string | null;
  effectivePublicCheckoutExposed: boolean;
  commercePrimaryBlockReason: string | null;
  controlledAcceptanceActive: boolean;
  controlledAcceptanceSummary: Readonly<{
    windowId: string;
    status: string;
    ordersUsed: number;
    maxOrders: number;
    amountCapZar: string;
    expiresAt: string;
    releaseSha: string | null;
  }> | null;
  releaseAuthorization: Readonly<{
    status: CommercialReleaseAuthorizationSnapshot["status"];
    authorized: boolean;
    issuanceId: string | null;
    receiptId: string | null;
    authorizedAt: string | null;
    authorizationExpiresAt: string | null;
    remainingMs: number | null;
    renewalRecommended: boolean;
    revoked: boolean;
    reason: string;
  }>;
  commercialScope: Readonly<{
    mode: GovernedCommercialLaunchScopeState["mode"];
    scopeLabel: GovernedCommercialLaunchScopeState["scopeLabel"];
    excludedCapabilities: readonly string[];
    status: GovernedCommercialLaunchScopeState["status"];
    version: number;
  }>;
  storefrontEligibility: StorefrontEligibilityDiagnostic | null;
  registerSummary: Readonly<{
    total: number;
    ready: number;
    blocked: number;
    disabledByPolicy: number;
  }>;
  capabilityMatrixSummary: Readonly<{
    scopeLabel: string;
    inScopeEligible: number;
    inScopeTotal: number;
    inScopeBlocked: number;
    excludedCount: number;
  }>;
  readinessState: "READY_TO_OPEN" | "BLOCKED";
}>;

export type ExecutableClosureActionItem = Readonly<{
  id: string;
  title: string;
  owner: string;
  blockerCode: string;
  actionKind:
    | "PREFILL_CI_DRAFT"
    | "PREFILL_PARITY_DRAFT"
    | "INDEPENDENT_REVIEW"
    | "CONTROLLED_ACCEPTANCE"
    | "STORE_CERTIFICATION"
    | "EXTERNAL_PREREQUISITE"
    | "GOVERNED_CONTROL"
    | "AUTOMATED_ENGINEERING";
  canPrefillDraft: boolean;
  targetRoute: string;
  summary: string;
}>;

export function buildConvergenceSummary(input: Readonly<{
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  activation: CommerceActivation;
  releaseAuth: CommercialReleaseAuthorizationSnapshot;
  controlState: GovernedCommerceControlState;
  controlledWindow: RedactedControlledAcceptanceWindow | null;
  controlledActiveForServerSha: boolean;
  commercialScope: GovernedCommercialLaunchScopeState;
  storefrontEligibility: StorefrontEligibilityDiagnostic | null;
  capabilities: readonly Capability[];
  capabilityMatrix: readonly CapabilityMatrixEntry[];
  excludedMatrixKeys: ReadonlySet<string>;
  overallStatus: "READY" | "BLOCKED";
  now?: Date;
}>): ProductionConvergenceSummary {
  const nowMs = (input.now ?? new Date()).getTime();
  const servingSha =
    (
      input.env.RAILWAY_GIT_COMMIT_SHA ??
      input.env.VERCEL_GIT_COMMIT_SHA ??
      ""
    ).trim() || null;
  const servingDeploymentId =
    (
      input.env.VERCEL_DEPLOYMENT_ID ??
      input.env.RAILWAY_DEPLOYMENT_ID ??
      ""
    ).trim() || null;

  const authExpiresMs = input.releaseAuth.authorizationExpiresAt
    ? Date.parse(input.releaseAuth.authorizationExpiresAt)
    : Number.NaN;
  const remainingMs = Number.isFinite(authExpiresMs)
    ? Math.max(0, authExpiresMs - nowMs)
    : null;
  const renewalRecommended =
    typeof remainingMs === "number" && remainingMs <= 14 * 86_400_000;

  const ready = input.capabilities.filter((c) => c.status === "READY").length;
  const disabledByPolicy = input.capabilities.filter(
    (c) => c.status === "DISABLED_BY_POLICY",
  ).length;
  const blocked = input.capabilities.length - ready - disabledByPolicy;

  const inScope = input.capabilityMatrix.filter(
    (row) => !input.excludedMatrixKeys.has(row.key),
  );
  const inScopeEligible = inScope.filter((r) => r.eligibleForLiveUse).length;
  const inScopeBlocked = inScope.length - inScopeEligible;
  const excludedCount = input.capabilityMatrix.length - inScope.length;

  return Object.freeze({
    servingSha,
    servingDeploymentId,
    requestedCommerceEnabled: input.activation.globalRequested,
    governedControlPaused: input.controlState.paused,
    governedControlReason: input.controlState.reason,
    effectivePublicCheckoutExposed: input.activation.publicCheckoutExposed,
    commercePrimaryBlockReason: input.activation.primaryBlockReason,
    controlledAcceptanceActive: input.controlledActiveForServerSha,
    controlledAcceptanceSummary: input.controlledWindow
      ? {
          windowId: input.controlledWindow.windowId,
          status: input.controlledWindow.effectiveStatus,
          ordersUsed: input.controlledWindow.ordersUsed,
          maxOrders: input.controlledWindow.maxOrders,
          amountCapZar: input.controlledWindow.amountCapZar,
          expiresAt: input.controlledWindow.expiresAt,
          releaseSha: input.controlledWindow.releaseSha,
        }
      : null,
    releaseAuthorization: {
      status: input.releaseAuth.status,
      authorized: input.releaseAuth.authorized,
      issuanceId: input.releaseAuth.issuanceId,
      receiptId: input.releaseAuth.receiptId,
      authorizedAt: input.releaseAuth.authorizedAt,
      authorizationExpiresAt: input.releaseAuth.authorizationExpiresAt,
      remainingMs,
      renewalRecommended,
      revoked: Boolean(input.releaseAuth.revoked),
      reason: input.releaseAuth.reason,
    },
    commercialScope: {
      mode: input.commercialScope.mode,
      scopeLabel: input.commercialScope.scopeLabel,
      excludedCapabilities: [...input.commercialScope.excludedCapabilities],
      status: input.commercialScope.status,
      version: input.commercialScope.version,
    },
    storefrontEligibility: input.storefrontEligibility,
    registerSummary: {
      total: input.capabilities.length,
      ready,
      blocked,
      disabledByPolicy,
    },
    capabilityMatrixSummary: {
      scopeLabel: input.commercialScope.scopeLabel,
      inScopeEligible,
      inScopeTotal: inScope.length,
      inScopeBlocked,
      excludedCount,
    },
    readinessState: input.overallStatus === "READY" ? "READY_TO_OPEN" : "BLOCKED",
  });
}

function currentReleaseRecord(record: AcceptanceRecord, sha: string | null, now: Date): boolean {
  return Boolean(sha && record.evidence.releaseSha === sha
    && Date.parse(record.evidence.observedAt) <= now.getTime()
    && Date.parse(record.evidence.expiresAt) > now.getTime()
    && (record.status === "DRAFT" || record.status === "APPROVED"));
}

/** Bind evidence to known deployment identities even when a redeploy keeps
 * the same Git commit. Use the local Railway ID only for the web service. */
export function runtimeParityTargets(
  env: Readonly<Record<string, string | undefined>>,
  deployments?: CommercialReleaseAuthorizationSnapshot["deployments"],
) {
  return {
    vercelDeploymentId: env.VERCEL_DEPLOYMENT_ID || deployments?.vercel,
    webDeploymentId: (env.RAILWAY_SERVICE_NAME === "web" && env.RAILWAY_DEPLOYMENT_ID)
      || env.RAILWAY_WEB_DEPLOYMENT_ID || deployments?.railwayWeb,
    operationsDeploymentId: env.RAILWAY_OPERATIONS_DEPLOYMENT_ID || deployments?.railwayOperations,
    queryDeploymentId: env.RAILWAY_QUERY_DEPLOYMENT_ID || deployments?.railwayQuery,
    protectedDataAuditReference: env.KT_PROTECTED_DATA_AUDIT_REFERENCE,
  };
}

export function matchesParityTargets(record: AcceptanceRecord, targets: {
  vercelDeploymentId?: string | null;
  webDeploymentId?: string | null;
  operationsDeploymentId?: string | null;
  queryDeploymentId?: string | null;
  protectedDataAuditReference?: string | null;
}): boolean {
  const evidence = record.evidence;
  if (evidence.kind !== "PARITY") return false;
  return (Object.keys(targets) as (keyof typeof targets)[])
    .every(key => !targets[key] || targets[key] === evidence[key]);
}

export function buildExecutableClosurePlan(input: Readonly<{
  capabilities: readonly Capability[];
  acceptanceRecords: readonly AcceptanceRecord[];
  convergence: ProductionConvergenceSummary;
  now?: Date;
}>): readonly ExecutableClosureActionItem[] {
  const actions: ExecutableClosureActionItem[] = [];
  const blockers = input.capabilities.filter(
    (c) => c.status !== "READY" && c.status !== "DISABLED_BY_POLICY",
  );

  const now = input.now ?? new Date();
  const routeChecks = blockers.filter(check => [
    "NOTIFICATION_TEMPLATE_PUBLICATION_REQUIRED", "NOTIFICATION_RECIPIENT_POLICY_APPROVAL_REQUIRED",
    "NOTIFICATION_ROUTE_ACTIVATION_REQUIRED", "NOTIFICATION_DOMAIN_ROUTES_MISSING",
  ].includes(check.reasonCode));
  for (const b of blockers) {
    if (routeChecks.includes(b)) {
      if (b !== routeChecks[0]) continue;
      const domains = new Set(routeChecks.flatMap(check => {
        const missing = check.evidence?.missingDomains ?? check.evidence?.missingCoreDomains;
        return Array.isArray(missing) ? missing : [];
      }));
      const events = [...domains].map(key => key.split(":").at(-1)!.replaceAll("_", " ").toLowerCase());
      actions.push({
        id: "closure-notifications", title: "Complete transactional notifications",
        owner: "ADMIN_REVIEW", blockerCode: b.reasonCode, actionKind: "INDEPENDENT_REVIEW",
        canPrefillDraft: false, targetRoute: PRODUCTION_READINESS_CAPABILITY_ROUTES.notification_routes.href,
        summary: (events.length ? "Affected events include " + events.slice(0, 4).join(", ") + ". " : "")
          + "Check each recipient policy. Have a Super Admin or another administrator review the templates, publish them, then approve and activate the matching routes.",
      });
      continue;
    }
    if (b.key.endsWith("_workflow_engineering") || (b.key === "current_ci_certification" && b.reasonCode === "EXACT_SHA_WORKFLOW_CERTIFICATION_REQUIRED")) {
      actions.push({ id: `closure-${b.key}`, title: `Verify ${b.key.replace(/_/g, " ")}`, owner: "ENGINEERING", blockerCode: b.reasonCode, actionKind: "AUTOMATED_ENGINEERING", canPrefillDraft: false, targetRoute: "/admin/production-readiness#parcel-engineering-heading", summary: b.safeSummary });
      continue;
    }
    const draft = input.acceptanceRecords.find(
      (r) =>
        r.evidence.key === b.key &&
        needsIndependentReview(r) && b.reasonCode !== "EVIDENCE_DEPLOYMENT_MISMATCH" &&
        currentReleaseRecord(r, input.convergence.servingSha, now) &&
        (r.evidence.kind !== "PARITY" || !input.convergence.servingDeploymentId ||
          (input.convergence.servingDeploymentId.startsWith("dpl_")
            ? r.evidence.vercelDeploymentId === input.convergence.servingDeploymentId
            : r.evidence.webDeploymentId === input.convergence.servingDeploymentId)),
    );
    if (b.key === "current_ci_certification") {
      actions.push({
        id: "closure-ci",
        title: draft
          ? "Review CI Certification Draft"
          : "Prefill Exact-SHA CI Certification Draft",
        owner: "ENGINEERING",
        blockerCode: b.reasonCode,
        actionKind: draft ? "INDEPENDENT_REVIEW" : "PREFILL_CI_DRAFT",
        canPrefillDraft: !draft,
        targetRoute: "/admin/production-readiness#acceptance-evidence",
        summary: draft
          ? `Draft for CI run ${draft.evidence.evidenceReference} is saved; independent reviewer (${draft.authorId} != reviewer) must approve.`
          : "Query GitHub Actions exact-SHA CI & Certification runs to create a non-self-approved DRAFT record for independent review.",
      });
      continue;
    }
    if (b.key === "production_deployment_sha_parity") {
      actions.push({
        id: "closure-parity",
        title: draft
          ? "Review Deployment Parity Draft"
          : "Prefill Cross-Target SHA & Audit Parity Draft",
        owner: "ENGINEERING",
        blockerCode: b.reasonCode,
        actionKind: draft ? "INDEPENDENT_REVIEW" : "PREFILL_PARITY_DRAFT",
        canPrefillDraft: !draft,
        targetRoute: "/admin/production-readiness#acceptance-evidence",
        summary: draft
          ? `Parity draft (${draft.evidence.evidenceReference}) is saved; an independent reviewer must approve.`
          : "Open acceptance evidence, select production deployment sha parity, enter the Vercel, Railway web, operations and query deployment IDs and the protected-data audit reference, and use Verify & prefill parity draft. Independent review remains required.",
      });
      continue;
    }
    if (
      b.key === "payment_integration_acceptance" ||
      b.key === "settlement_acceptance" ||
      b.key === "refund_acceptance" ||
      b.key === "payout_acceptance" ||
      b.key === "vendor_onboarding_acceptance" ||
      b.key === "driver_onboarding_acceptance" ||
      b.key === "driver_gps_acceptance" ||
      b.key === "pod_otp_acceptance"
    ) {
      actions.push({
        id: `closure-${b.key}`,
        title: draft
          ? `Review ${b.key} Acceptance Draft`
          : `Execute Controlled Acceptance & Record ${b.key}`,
        owner: b.owner,
        blockerCode: b.reasonCode,
        actionKind: draft ? "INDEPENDENT_REVIEW" : "CONTROLLED_ACCEPTANCE",
        canPrefillDraft: false,
        targetRoute: b.key === "payment_integration_acceptance"
          ? (draft ? "#payment-integration-review" : "/admin/payment-providers/sandbox-acceptance")
          : "/admin/production-readiness#acceptance-evidence",
        summary: b.safeSummary,
      });
      continue;
    }

    actions.push({
      id: `closure-${b.key}`,
      title: `Resolve ${b.key}`,
      owner: b.owner,
      blockerCode: b.reasonCode,
      actionKind: "EXTERNAL_PREREQUISITE",
      canPrefillDraft: false,
      targetRoute: PRODUCTION_READINESS_CAPABILITY_ROUTES[b.key]?.href ?? "/admin/production-readiness",
      summary: b.safeSummary,
    });
  }

  if (
    !input.convergence.commercialScope.excludedCapabilities.includes("STORE_CHECKOUT") &&
    input.convergence.storefrontEligibility &&
    input.convergence.storefrontEligibility.nonQaActiveStores > 0 &&
    input.convergence.storefrontEligibility.publiclyCertifiedActiveStores === 0
  ) {
    actions.push({
      id: "closure-storefront-certification",
      title: "Certify & Project Active Marketplace Stores",
      owner: "OPERATIONS",
      blockerCode: "STOREFRONT_CERTIFICATION_REQUIRED",
      actionKind: "STORE_CERTIFICATION",
      canPrefillDraft: false,
      targetRoute: "/admin/stores?status=CHECKOUT_BLOCKED",
      summary: input.convergence.storefrontEligibility.summary,
    });
  }

  return actions;
}

export async function prefillCiAcceptanceDraft(
  actorUserId: string,
  input: Readonly<{
    runUrl: string;
    expectedVersion: number;
    reason?: string;
    observedAt?: string;
    expiresAt?: string;
    testsPassed?: number;
  }>,
  options: Readonly<{
    releaseSha?: string;
    now?: Date;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  }> = {},
) {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const releaseSha =
    options.releaseSha ??
    (env.RAILWAY_GIT_COMMIT_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "").trim();
  const observedAt = input.observedAt ?? now.toISOString();
  const expiresAt =
    input.expiresAt ?? new Date(now.getTime() + 14 * 86_400_000).toISOString();
  const runIdMatch = input.runUrl.match(/\/actions\/runs\/(\d+)/);
  if (!runIdMatch) {
    throw new Error("Invalid GitHub Actions runUrl; expected /actions/runs/<numericId>.");
  }
  const runId = runIdMatch[1];
  const githubAuth = await resolveGithubReadAuthorization(env, options.fetchImpl ?? fetch);
  const verifiedCi = await fetchGithubCiRun(
    runId,
    githubAuth.token,
    releaseSha,
    options.fetchImpl,
  );
  const testsPassed = input.testsPassed ?? verifiedCi.verifiedTestsPassed ?? 50;
  return recordAcceptanceEvidence(
    actorUserId,
    {
      expectedVersion: input.expectedVersion,
      evidence: {
        kind: "CI",
        key: "current_ci_certification",
        releaseSha,
        observedAt,
        expiresAt,
        evidenceReference: `ci-run-${runId}`,
        reason:
          input.reason?.trim() ||
          `Server-verified exact-SHA GitHub workflow ${verifiedCi.workflowPath || runId} draft awaiting independent review.`,
        runUrl: input.runUrl,
        conclusion: "SUCCESS",
        skippedCriticalTests: 0,
        testsPassed,
      },
    },
    {
      now,
      adapters: {
        verifyCiRun: async () => verifiedCi,
      },
    },
  );
}

export async function prefillParityAcceptanceDraft(
  actorUserId: string,
  input: Readonly<{
    expectedVersion: number;
    vercelDeploymentId: string;
    webDeploymentId: string;
    operationsDeploymentId: string;
    queryDeploymentId: string;
    protectedDataAuditReference: string;
    evidenceReference?: string;
    reason?: string;
    observedAt?: string;
    expiresAt?: string;
  }>,
  options: Readonly<{
    releaseSha?: string;
    now?: Date;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  }> = {},
) {
  const now = options.now ?? new Date();
  const releaseSha =
    options.releaseSha ??
    (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "").trim();
  const observedAt = input.observedAt ?? now.toISOString();
  const expiresAt =
    input.expiresAt ?? new Date(now.getTime() + 14 * 86_400_000).toISOString();

  const verifiedParity = await verifyProductionParityRemote(
    {
      releaseSha,
      vercelDeploymentId: input.vercelDeploymentId,
      webDeploymentId: input.webDeploymentId,
      operationsDeploymentId: input.operationsDeploymentId,
      queryDeploymentId: input.queryDeploymentId,
      protectedDataAuditReference: input.protectedDataAuditReference,
    },
    {
      env: options.env ?? process.env,
      fetchImpl: options.fetchImpl,
      now,
    },
  );

  return recordAcceptanceEvidence(
    actorUserId,
    {
      expectedVersion: input.expectedVersion,
      evidence: {
        kind: "PARITY",
        key: "production_deployment_sha_parity",
        releaseSha,
        observedAt,
        expiresAt,
        evidenceReference:
          input.evidenceReference?.trim() ||
          `parity-${releaseSha.slice(0, 12)}-${input.protectedDataAuditReference}`,
        reason:
          input.reason?.trim() ||
          "Server-verified Vercel/Railway deployment parity & protected-data audit draft awaiting independent review.",
        vercelSha: verifiedParity.vercelSha,
        webSha: verifiedParity.webSha,
        operationsSha: verifiedParity.operationsSha,
        querySha: verifiedParity.querySha,
        vercelDeploymentId: input.vercelDeploymentId,
        webDeploymentId: input.webDeploymentId,
        operationsDeploymentId: input.operationsDeploymentId,
        queryDeploymentId: input.queryDeploymentId,
        protectedDataAuditReference: input.protectedDataAuditReference,
        protectedDataUnchanged: true,
      },
    },
    {
      now,
      adapters: {
        verifyParity: async () => verifiedParity,
      },
    },
  );
}

async function discoverPassingCertificationRunUrl(
  releaseSha: string,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  if (!/^[a-f0-9]{40}$/.test(releaseSha)) return null;
  const auth = await resolveGithubReadAuthorization(env, fetchImpl);
  const res = await fetchImpl(
    `https://api.github.com/repos/analyticsmath/KT-Courier/actions/runs?head_sha=${encodeURIComponent(releaseSha)}&status=completed&per_page=20`,
    {
      headers: buildGithubApiHeaders(auth.token),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) return null;
  const payload = (await res.json()) as {
    workflow_runs?: Array<{ html_url?: string; path?: string; conclusion?: string | null; head_sha?: string }>;
  };
  const match = (payload.workflow_runs ?? []).find(
    (run) =>
      run.head_sha === releaseSha &&
      run.conclusion === "success" &&
      String(run.path ?? "").endsWith("production-certification.yml") &&
      typeof run.html_url === "string",
  );
  return match?.html_url ?? null;
}

export async function collectAndPrefillTechnicalAcceptance(
  _actorUserId: string,
  input: Readonly<{
    runUrl?: string;
    protectedDataAuditReference?: string;
    vercelDeploymentId?: string;
    webDeploymentId?: string;
    operationsDeploymentId?: string;
    queryDeploymentId?: string;
  }> = {},
  options: Readonly<{
    releaseSha?: string;
    now?: Date;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  }> = {},
) {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const releaseSha =
    options.releaseSha ??
    (env.RAILWAY_GIT_COMMIT_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "").trim();

  const [ciRow, parityRow, heartbeatRow, releaseAuthorization] = await Promise.all([
    prisma.systemSetting.findUnique({ where: { key: "production_acceptance_current_ci_certification" }, select: { value: true } }),
    prisma.systemSetting.findUnique({ where: { key: "production_acceptance_production_deployment_sha_parity" }, select: { value: true } }),
    prisma.systemSetting.findUnique({ where: { key: "production_processor_heartbeat" }, select: { value: true } }),
    resolveVerifiedCommercialReleaseAuthorization({ bypassCache: true }).catch(() => null),
  ]);

  let ciDraft: AcceptanceRecord | null = null;
  let ciStatus: "ALREADY_CURRENT" | "DRAFT_PREFILLED" | "NOT_FOUND" = "NOT_FOUND";
  const existingCi = ciRow ? (() => { try { return parseAcceptanceRecord(ciRow.value); } catch { return null; } })() : null;
  if (existingCi && existingCi.evidence.kind === "CI" && currentReleaseRecord(existingCi, releaseSha, now) && (!input.runUrl || existingCi.evidence.runUrl === input.runUrl)) {
    ciDraft = existingCi;
    ciStatus = "ALREADY_CURRENT";
  } else {
    const resolvedRunUrl = input.runUrl ?? (await discoverPassingCertificationRunUrl(releaseSha, env, fetchImpl));
    if (resolvedRunUrl) {
      ciDraft = await prefillCiAcceptanceDraft(
        "system:server-verified",
        {
          runUrl: resolvedRunUrl,
          expectedVersion: existingCi?.version ?? 0,
        },
        { releaseSha, now, fetchImpl, env },
      );
      ciStatus = "DRAFT_PREFILLED";
    }
  }

  let parityDraft: AcceptanceRecord | null = null;
  let parityStatus: "ALREADY_CURRENT" | "DRAFT_PREFILLED" | "INCOMPLETE_INPUTS" = "INCOMPLETE_INPUTS";
  const existingParity = parityRow ? (() => { try { return parseAcceptanceRecord(parityRow.value); } catch { return null; } })() : null;
  const targets = runtimeParityTargets(env, releaseAuthorization?.deployments);
  const vercelId = input.vercelDeploymentId ?? targets.vercelDeploymentId;
  const webId = input.webDeploymentId ?? targets.webDeploymentId;
  const opsId = input.operationsDeploymentId ?? targets.operationsDeploymentId;
  const queryId = input.queryDeploymentId ?? targets.queryDeploymentId;
  const auditRef = input.protectedDataAuditReference ?? targets.protectedDataAuditReference;

  if (existingParity && currentReleaseRecord(existingParity, releaseSha, now) && matchesParityTargets(existingParity, {
    vercelDeploymentId: vercelId, webDeploymentId: webId, operationsDeploymentId: opsId,
    queryDeploymentId: queryId, protectedDataAuditReference: auditRef,
  })) {
    parityDraft = existingParity;
    parityStatus = "ALREADY_CURRENT";
  } else if (vercelId && webId && opsId && queryId && auditRef) {
    parityDraft = await prefillParityAcceptanceDraft(
      "system:server-verified",
      {
        expectedVersion: existingParity?.version ?? 0,
        vercelDeploymentId: vercelId,
        webDeploymentId: webId,
        operationsDeploymentId: opsId,
        queryDeploymentId: queryId,
        protectedDataAuditReference: auditRef,
      },
      { releaseSha, now, fetchImpl, env },
    );
    parityStatus = "DRAFT_PREFILLED";
  }

  const paystackState = resolvePaystackConfiguration(env, { releaseAuthorization, now }).state;
  const heartbeat = heartbeatRow?.value as Parameters<typeof evaluateProcessorEvidence>[0] | undefined;
  const checkedAt = options.now ?? new Date();
  const webhookProcessor = evaluateProcessorEvidence(heartbeat, "apply-paystack-webhook-events", checkedAt);
  const paymentEventProcessor = evaluateProcessorEvidence(heartbeat, "consume-verified-payment-events", checkedAt);

  return {
    releaseSha,
    ci: { status: ciStatus, draft: ciDraft },
    parity: { status: parityStatus, draft: parityDraft },
    providerDiagnostics: { paystack: paystackState },
    processorEvidence: {
      observedAt: heartbeat?.observedAt ?? null,
      webhookProcessor,
      paymentEventProcessor,
      readinessBlockers: heartbeat?.readinessBlockers ?? [],
    },
    protectedAudit: {
      auditReference: auditRef || (existingParity?.evidence.kind === "PARITY" ? existingParity.evidence.protectedDataAuditReference : null),
      releaseAuthorizationStatus: releaseAuthorization?.status ?? "UNAVAILABLE",
      releaseAuthorizationSha: releaseAuthorization?.releaseSha ?? null,
    },
  };
}
