import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  evaluateGovernedCommercialLaunchScope,
  GOVERNED_COMMERCE_CONTROL_KEY,
  GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
} from "@/lib/governance/commercial-scope";
import { diagnoseStorefrontProjectionEligibility } from "@/lib/production-readiness/storefront-diagnostics";
import {
  buildConvergenceSummary,
  buildExecutableClosurePlan,
  matchesParityTargets,
} from "@/lib/production-readiness/closure-prefill";
import {
  reconcileBoardWithCapabilityMatrix,
  resolveExcludedCapabilityMatrixKeys,
} from "@/lib/production-readiness/reconciliation";
import { capability } from "@/lib/production-readiness/contracts";
import type { CapabilityMatrixEntry } from "@/lib/production-readiness/capability-matrix.service";

const SHA = "d083785b26f128cec029133e442e5313553c495c";

describe("P3-FIX-04 & §8 Convergence DTO, Storefront Eligibility Diagnostics, and Governed Scope", () => {
  it("defaults safely to CORE_LAUNCH_V1 / APPROVED_CORE_SCOPE_ONLY and transitions under valid dual control", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const defaultScope = evaluateGovernedCommercialLaunchScope(null, now);
    expect(defaultScope.mode).toBe("CORE_LAUNCH_V1");
    expect(defaultScope.scopeLabel).toBe("APPROVED_CORE_SCOPE_ONLY");
    expect(defaultScope.excludedCapabilities).toEqual([
      "ADVERTISING",
      "PROMOTERS",
      "SUBSCRIPTIONS",
    ]);

    // Self-approved record MUST fail closed back to default CORE_LAUNCH_V1
    const selfApproved = evaluateGovernedCommercialLaunchScope(
      {
        status: "APPROVED",
        mode: "FULL_COMMERCIAL_SCOPE",
        excludedCapabilities: [],
        requestedByUserId: "admin-1",
        requestedAt: "2026-12-03T10:00:00.000Z",
        reason: "Trying self approval",
        approvedByUserId: "admin-1",
        approvedAt: "2026-12-03T11:00:00.000Z",
        approvalNote: "Self approve attempt",
        revokedByUserId: null,
        revokedAt: null,
        version: 2,
      },
      now,
    );
    expect(selfApproved.mode).toBe("CORE_LAUNCH_V1");
    expect(selfApproved.approved).toBe(false);

    // Distinct checker full commercial scope succeeds cleanly
    const fullScope = evaluateGovernedCommercialLaunchScope(
      {
        status: "APPROVED",
        mode: "FULL_COMMERCIAL_SCOPE",
        excludedCapabilities: [],
        requestedByUserId: "admin-1",
        requestedAt: "2026-12-03T10:00:00.000Z",
        reason: "Enable full commercial scope after readiness review",
        approvedByUserId: "admin-2",
        approvedAt: "2026-12-03T11:00:00.000Z",
        approvalNote: "Verified all modules ready",
        revokedByUserId: null,
        revokedAt: null,
        version: 2,
      },
      now,
    );
    expect(fullScope.mode).toBe("FULL_COMMERCIAL_SCOPE");
    expect(fullScope.scopeLabel).toBe("FULL_COMMERCIAL_SCOPE");
    expect(fullScope.excludedCapabilities).toEqual([]);
    expect(GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY).toBe("platform.commercial_launch_scope");
    expect(GOVERNED_COMMERCE_CONTROL_KEY).toBe("kt_commercial_activation_control");
  });

  it("diagnoses active DB stores vs 0 public StorefrontStoreDocument projections accurately", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const mockDb = {
      store: {
        findMany: vi.fn(async () => [
          {
            id: "st-missing-cert",
            _count: { catalogOffers: 0 },
            slug: "store-1",
            status: "ACTIVE",
            isQaAcceptance: false,
            checkoutCertification: null,
            storefrontDocument: null,
          },
          {
            id: "st-pending-cert",
            _count: { catalogOffers: 3 },
            slug: "store-2",
            status: "ACTIVE",
            isQaAcceptance: false,
            checkoutCertification: {
              status: "PENDING_REVIEW",
              preparedByUserId: "op-1",
              approvedByUserId: null,
              approvedAt: null,
              expiresAt: new Date("2027-01-01T00:00:00Z"),
            },
            storefrontDocument: { publicStatus: "INELIGIBLE", publishedOfferCount: 0 },
          },
          {
            id: "st-ok",
            _count: { catalogOffers: 12 },
            slug: "store-3",
            status: "ACTIVE",
            isQaAcceptance: false,
            checkoutCertification: {
              status: "APPROVED",
              preparedByUserId: "op-1",
              approvedByUserId: "op-2",
              approvedAt: new Date("2026-12-01T00:00:00Z"),
              expiresAt: new Date("2027-01-01T00:00:00Z"),
            },
            storefrontDocument: { publicStatus: "ACTIVE", publishedOfferCount: 12 },
          },
          {
            id: "st-qa",
            _count: { catalogOffers: 0 },
            slug: "qa-store",
            status: "ACTIVE",
            isQaAcceptance: true,
            checkoutCertification: null,
            storefrontDocument: null,
          },
        ]),
      },
      $queryRaw: vi.fn(async () => [{ storeId: "st-ok" }]),
      storefrontProductDocument: {
        count: vi.fn(async () => 12),
      },
    };

    const diag = await diagnoseStorefrontProjectionEligibility(mockDb, now);
    expect(diag).not.toBeNull();
    expect(diag?.activeDbStores).toBe(4);
    expect(diag?.nonQaActiveStores).toBe(3);
    expect(diag?.publiclyCertifiedActiveStores).toBe(1);
    expect(diag?.publicProductDocumentsActive).toBe(12);
    expect(mockDb.storefrontProductDocument.count).toHaveBeenCalledWith({ where: { status: "ACTIVE", searchable: true, storeId: { in: ["st-ok"] } } });
    expect(diag?.blockingReasons).toEqual({
      missingCertification: 1,
      certificationNotApproved: 1,
      certificationSelfApproved: 1,
      certificationExpired: 0,
      projectionMissingOrInactive: 2,
      zeroPublishedOffers: 1,
      excludedByPublicQuery: 0,
    });
    expect(diag?.sampleStores.find(x => x.storeId === "st-missing-cert")?.reasons).toContain("ZERO_PUBLISHED_OFFERS");
    expect(diag?.sampleStores.find(x => x.storeId === "st-pending-cert")?.reasons).not.toContain("ZERO_PUBLISHED_OFFERS");
    expect(diag?.summary).toContain("3 active non-QA DB stores vs 1 publicly certified stores");

    mockDb.$queryRaw.mockResolvedValueOnce([]);
    const stale = await diagnoseStorefrontProjectionEligibility(mockDb, now);
    expect(stale?.publiclyCertifiedActiveStores).toBe(0);
    expect(stale?.blockingReasons.excludedByPublicQuery).toBe(1);
    expect(mockDb.storefrontProductDocument.count).toHaveBeenCalledTimes(1);
    mockDb.$queryRaw.mockRejectedValueOnce(new Error("unavailable"));
    expect(await diagnoseStorefrontProjectionEligibility(mockDb, now)).toBeNull();
    mockDb.storefrontProductDocument.count.mockRejectedValueOnce(new Error("unavailable"));
    expect(await diagnoseStorefrontProjectionEligibility(mockDb, now)).toBeNull();
  });

  it("reconciles dynamic excluded capability keys and builds actionable closure plan", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const excludedKeys = resolveExcludedCapabilityMatrixKeys(["ADVERTISING", "PROMOTERS"]);
    const entries = [
      capability("current_ci_certification", "BLOCKED_CONFIGURATION", "EVIDENCE_RELEASE_SHA_MISMATCH", "CI stale", "ENGINEERING"),
      capability("payment_integration_acceptance", "BLOCKED_LIVE_ACCEPTANCE", "EVIDENCE_RELEASE_SHA_MISMATCH", "Need payment acceptance", "FINANCE"),
    ];
    const matrix: CapabilityMatrixEntry[] = [
      {
        key: "PAYSTACK_CARD",
        label: "Paystack Card",
        sourceImplemented: true,
        isolatedTestPassSha: SHA,
        runtimeConfigured: true,
        externalEntitlementApproved: true,
        adminPolicyEffective: true,
        schedulerRegisteredAndHealthy: true,
        eligibleForLiveUse: true,
        lastBlockerCode: null,
      },
      {
        key: "SUBSCRIPTIONS",
        label: "Subscriptions",
        sourceImplemented: true,
        isolatedTestPassSha: SHA,
        runtimeConfigured: true,
        externalEntitlementApproved: false,
        adminPolicyEffective: false,
        schedulerRegisteredAndHealthy: true,
        eligibleForLiveUse: false,
        lastBlockerCode: "SUBSCRIPTIONS_CONSOLIDATED_VALIDATION_NOT_APPROVED",
      },
    ];
    const reconciled = reconcileBoardWithCapabilityMatrix(entries, matrix, excludedKeys);
    expect(reconciled.inScopeMatrixBlockers).toEqual(["SUBSCRIPTIONS"]);

    const convergence = buildConvergenceSummary({
      env: { RAILWAY_GIT_COMMIT_SHA: SHA, VERCEL_DEPLOYMENT_ID: "dpl_123" },
      activation: {
        globalRequested: true,
        switchSource: "KT_COMMERCE_ENABLED",
        hasConflictingLegacySwitch: false,
        runtime: "production",
        runtimeValid: true,
        publicCheckoutExposed: false,
        parcelCardAllowed: false,
        storeCardAllowed: false,
        eftChannelAllowed: false,
        codOffered: false,
        paystackMode: "live",
        paystackEnvironment: "production",
        temporarySandboxActive: false,
        localValidationBypassActive: false,
        primaryBlockReason: "COMMERCIAL_ACTIVATION_PAUSED",
        reasonCodes: ["COMMERCIAL_ACTIVATION_PAUSED"],
        warnings: [],
      },
      releaseAuth: {
        authorized: true,
        status: "RELEASE_AUTHORIZED",
        reason: "AUTHORIZED",
        releaseSha: SHA,
        issuanceId: "iss_1",
        receiptId: "rcpt_1",
        runtimeConfigDigest: "d".repeat(64),
        deployments: null,
        authorizedAt: "2026-12-03T10:00:00.000Z",
        authorizationExpiresAt: "2026-12-10T12:00:00.000Z",
        verifiedAt: now.toISOString(),
        leaseExpiresAt: "2026-12-03T12:02:00.000Z",
        revoked: false,
      },
      controlState: {
        state: "PAUSED",
        paused: true,
        reason: "Awaiting parity approval",
        updatedByUserId: "admin-1",
        updatedAt: now.toISOString(),
        version: 1,
      },
      controlledWindow: null,
      controlledActiveForServerSha: false,
      commercialScope: evaluateGovernedCommercialLaunchScope(null, now),
      storefrontEligibility: null,
      capabilities: entries,
      capabilityMatrix: matrix,
      excludedMatrixKeys: excludedKeys,
      overallStatus: reconciled.overallStatus,
      now,
    });

    expect(convergence.governedControlPaused).toBe(true);
    expect(convergence.releaseAuthorization.renewalRecommended).toBe(true); // < 14d remaining
    expect(convergence.servingSha).toBe(SHA);

    const plan = buildExecutableClosurePlan({
      capabilities: entries,
      acceptanceRecords: [],
      convergence,
    });
    expect(plan.map((p) => p.actionKind)).toEqual([
      "PREFILL_CI_DRAFT",
      "CONTROLLED_ACCEPTANCE",
    ]);
    expect(plan.map(p => p.targetRoute)).toEqual([
      "/admin/production-readiness#acceptance-evidence",
      "/admin/payment-providers/sandbox-acceptance",
    ]);
    const extraPlan = buildExecutableClosurePlan({
      capabilities: [
        capability("production_deployment_sha_parity", "BLOCKED_CONFIGURATION", "PROTECTED_DATA_AUDIT_REQUIRED", "Audit required", "ENGINEERING"),
        capability("cod_policy", "BLOCKED_EXTERNAL_INPUT", "COD_APPROVED_SCOPE_MISSING", "COD policy required", "FINANCE"),
        capability("marketplace_commission_plan_coverage", "BLOCKED_HUMAN_APPROVAL", "STORE_COMMISSION_PLAN_COVERAGE_INCOMPLETE", "Store plan required", "FINANCE"),
      ],
      acceptanceRecords: [],
      convergence,
    });
    expect(extraPlan.map(p => p.targetRoute)).toEqual([
      "/admin/production-readiness#acceptance-evidence",
      "/admin/payment-policies",
      "/admin/commission-plans",
    ]);
    expect([...plan, ...extraPlan].every(p => !p.targetRoute.startsWith("/api/"))).toBe(true);
    // Keep unused NextRequest import clean via compile-time check
    expect(typeof NextRequest).toBe("function");
  });

  it("enforces governed optional-module activation at runtime while preserving fail-closed static fallback", async () => {
    const { enforceGovernedModuleOrFallback } = await import("@/lib/governance/module-activation");
    const { resolvePromotersGovernedReady, resolveSubscriptionsGovernedReady, resolveAdvertisingGovernedReady } =
      await import("@/lib/governance/commercial-scope").then(async () => ({
        resolvePromotersGovernedReady: (await import("@/lib/promoters/production-readiness")).resolvePromotersGovernedReady,
        resolveSubscriptionsGovernedReady: (await import("@/lib/subscriptions/production-lock")).resolveSubscriptionsGovernedReady,
        resolveAdvertisingGovernedReady: (await import("@/lib/advertising/production-lock")).resolveAdvertisingGovernedReady,
      }));

    await expect(enforceGovernedModuleOrFallback(async () => true, () => { throw new Error("locked"); })).resolves.toBeUndefined();
    await expect(enforceGovernedModuleOrFallback(async () => false, () => { throw new Error("locked"); })).rejects.toThrow("locked");

    const now = new Date("2026-12-03T12:00:00.000Z");
    const approvedRecord = {
      status: "APPROVED",
      requestedByUserId: "req-1",
      requestedAt: "2026-12-03T10:00:00.000Z",
      reason: "Enable full commercial module activation",
      approvedByUserId: "rev-2",
      approvedAt: "2026-12-03T11:00:00.000Z",
      approvalNote: "Verified ready",
      revokedByUserId: null,
      revokedAt: null,
      version: 2,
    };
    const approvedDb = {
      systemSetting: {
        findUnique: async () => ({ value: approvedRecord, updatedAt: now }),
      },
    };
    expect(await resolvePromotersGovernedReady({ db: approvedDb, now, env: {} })).toBe(false);
    expect(await resolvePromotersGovernedReady({ db: approvedDb, now, env: { PROMOTER_REFERRAL_HMAC_SECRET: "fixture-signing-secret-at-least-32-characters" } })).toBe(true);
    expect(await resolveAdvertisingGovernedReady({ db: approvedDb, now, env: {} })).toBe(false);
    expect(await resolveAdvertisingGovernedReady({ db: approvedDb, now, env: { AD_SECRET: "fixture-advertising-secret-at-least-32-characters" } })).toBe(true);
    expect(
      await resolveSubscriptionsGovernedReady({
        db: approvedDb,
        env: {
          NODE_ENV: "test",
          KT_DATABASE_CLASSIFICATION: "test",
          PAYSTACK_MODE: "test",
          PAYSTACK_SECRET_KEY: "sk_test_fixture_only",
          NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
          PAYMENT_APP_ORIGIN: "https://example.test",
        },
        now,
      }),
    ).toBe(true);
    // Paystack missing/disabled blocks subscription active readiness even when approved
    expect(await resolveSubscriptionsGovernedReady({ db: approvedDb, env: { NODE_ENV: "production" }, now })).toBe(false);
  });
});

it("groups related cash template and route repairs while suppressing a deferred storefront step", () => {
  const event = "COURIER_ORDER:COURIER_CASH_COLLECTED";
  const plan = buildExecutableClosurePlan({
    capabilities: [
      capability("notification_templates", "BLOCKED_HUMAN_APPROVAL", "NOTIFICATION_TEMPLATE_PUBLICATION_REQUIRED", "Template", "ADMIN_REVIEW", { missingDomains: [event] }),
      capability("notification_routes", "BLOCKED_HUMAN_APPROVAL", "NOTIFICATION_ROUTE_ACTIVATION_REQUIRED", "Route", "ADMIN_REVIEW", { missingDomains: [event] }),
      capability("notification_domain_engineering", "BLOCKED_CONFIGURATION", "NOTIFICATION_DOMAIN_ROUTES_MISSING", "Missing", "ENGINEERING", { missingCoreDomains: [event] }),
    ],
    convergence: { commercialScope: { excludedCapabilities: ["STORE_CHECKOUT"] },
      storefrontEligibility: { nonQaActiveStores: 12, publiclyCertifiedActiveStores: 0 } } as never,
    acceptanceRecords: [],
  });
  expect(plan).toHaveLength(1);
  expect(plan[0].targetRoute).toBe("/admin/notifications/customer-orders");
  expect(plan[0].summary.match(/courier cash collected/g)).toHaveLength(1);
});

it("does not recycle an expired or superseded parity draft for a same-SHA redeployment", () => {
  const draft = { status: "DRAFT", evidence: {
    kind: "PARITY", key: "production_deployment_sha_parity", releaseSha: SHA,
    observedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-05T00:00:00Z",
    vercelDeploymentId: "dpl_first", queryDeploymentId: "query-first",
  } } as const;
  expect(matchesParityTargets(draft as never, { queryDeploymentId: "query-next" })).toBe(false);
  expect(matchesParityTargets(draft as never, { queryDeploymentId: "query-first" })).toBe(true);
  const step = (date: string, id: string) => buildExecutableClosurePlan({
    now: new Date(date), acceptanceRecords: [draft as never],
    capabilities: [capability("production_deployment_sha_parity", "BLOCKED_CONFIGURATION", "AUDIT", "Audit", "ENGINEERING")],
    convergence: { servingSha: SHA, servingDeploymentId: id, commercialScope: { excludedCapabilities: [] } } as never,
  })[0].actionKind;
  expect(step("2026-12-03", "dpl_first")).toBe("INDEPENDENT_REVIEW");
  expect(step("2026-12-05", "dpl_first")).toBe("PREFILL_PARITY_DRAFT");
  expect(step("2026-12-03", "dpl_next")).toBe("PREFILL_PARITY_DRAFT");
});

it("binds a web deployment without mistaking the operations process for the web app", async () => {
  const { runtimeParityTargets } = await import("@/lib/production-readiness/closure-prefill");
  const env = { RAILWAY_SERVICE_NAME: "web", RAILWAY_DEPLOYMENT_ID: "current", RAILWAY_WEB_DEPLOYMENT_ID: "previous" };
  expect(runtimeParityTargets(env).webDeploymentId).toBe("current");
  expect(runtimeParityTargets({ ...env, RAILWAY_SERVICE_NAME: "operations" }).webDeploymentId).toBe("previous");
});

it("routes a current payment draft or stranded self-approval to review without another payment", () => {
  const step = (status: string, approverId: string | null, releaseSha = SHA) => buildExecutableClosurePlan({
    now: new Date("2026-12-03"),
    acceptanceRecords: [{ status, authorId: "owner", approverId, evidence: {
      kind: "SANDBOX", key: "payment_integration_acceptance", releaseSha,
      observedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-05T00:00:00Z",
    } } as never],
    capabilities: [capability("payment_integration_acceptance", "BLOCKED_HUMAN_APPROVAL", "INDEPENDENT_REVIEW_REQUIRED", "Review", "FINANCE")],
    convergence: { servingSha: SHA, commercialScope: { excludedCapabilities: [] } } as never,
  })[0];
  for (const review of [step("DRAFT", null), step("APPROVED", "owner")]) {
    expect(review.actionKind).toBe("INDEPENDENT_REVIEW");
    expect(review.targetRoute).toBe("#payment-integration-review");
  }
  expect(step("REVOKED", "owner").actionKind).toBe("CONTROLLED_ACCEPTANCE");
  expect(step("DRAFT", null, "a".repeat(40)).actionKind).toBe("CONTROLLED_ACCEPTANCE");
});
