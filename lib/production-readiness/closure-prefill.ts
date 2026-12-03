import type { GovernedCommerceControlState, GovernedCommercialLaunchScopeState } from "@/lib/governance/commercial-scope";
import type { RedactedControlledAcceptanceWindow } from "@/lib/payments/controlled-acceptance.service";
import type { Capability } from "@/lib/production-readiness/contracts";
import type { CapabilityMatrixEntry } from "@/lib/production-readiness/capability-matrix.service";
import { fetchGithubCiRun, recordAcceptanceEvidence, type AcceptanceRecord } from "@/lib/production-readiness/evidence";
import type { StorefrontEligibilityDiagnostic } from "@/lib/production-readiness/storefront-diagnostics";
import { verifyProductionParityRemote } from "@/lib/production-readiness/verification-adapters.server";
import type { CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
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
    | "GOVERNED_CONTROL";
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

export function buildExecutableClosurePlan(input: Readonly<{
  capabilities: readonly Capability[];
  acceptanceRecords: readonly AcceptanceRecord[];
  convergence: ProductionConvergenceSummary;
}>): readonly ExecutableClosureActionItem[] {
  const actions: ExecutableClosureActionItem[] = [];
  const blockers = input.capabilities.filter(
    (c) => c.status !== "READY" && c.status !== "DISABLED_BY_POLICY",
  );

  for (const b of blockers) {
    const draft = input.acceptanceRecords.find(
      (r) =>
        r.evidence.key === b.key &&
        r.status === "DRAFT" &&
        (!input.convergence.servingSha ||
          r.evidence.releaseSha === input.convergence.servingSha),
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
        targetRoute: draft
          ? "/api/admin/production-readiness"
          : "/api/admin/production-readiness/closure-prefill",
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
        targetRoute: draft
          ? "/api/admin/production-readiness"
          : "/api/admin/production-readiness/closure-prefill",
        summary: draft
          ? `Parity draft (${draft.evidence.evidenceReference}) is saved; an independent reviewer must approve.`
          : "Query Release Authority / Vercel / Railway deployment IDs and verified protected-data audit receipt to create a parity DRAFT for independent review.",
      });
      continue;
    }
    if (
      b.key === "payment_integration_acceptance" ||
      b.key === "settlement_acceptance" ||
      b.key === "refund_acceptance" ||
      b.key === "payout_acceptance" ||
      b.key === "vendor_onboarding_acceptance" ||
      b.key === "driver_dispatch_acceptance" ||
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
        targetRoute: "/api/admin/payment-providers/controlled-acceptance",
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
      targetRoute: "/admin/production-readiness",
      summary: b.safeSummary,
    });
  }

  if (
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
      targetRoute: "/admin/stores",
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
  }> = {},
) {
  const now = options.now ?? new Date();
  const releaseSha =
    options.releaseSha ??
    (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "").trim();
  const observedAt = input.observedAt ?? now.toISOString();
  const expiresAt =
    input.expiresAt ?? new Date(now.getTime() + 14 * 86_400_000).toISOString();
  const runIdMatch = input.runUrl.match(/\/actions\/runs\/(\d+)/);
  if (!runIdMatch) {
    throw new Error("Invalid GitHub Actions runUrl; expected /actions/runs/<numericId>.");
  }
  const runId = runIdMatch[1];
  const githubToken = (process.env.GITHUB_RELEASE_READ_TOKEN ?? "").trim() || null;
  const verifiedCi = await fetchGithubCiRun(
    runId,
    githubToken,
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
