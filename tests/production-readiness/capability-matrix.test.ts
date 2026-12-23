import { describe, expect, it } from "vitest";
import { capability } from "@/lib/production-readiness/contracts";
import { buildCapabilityMatrix } from "@/lib/production-readiness/capability-matrix.service";
import type { AcceptanceRecord } from "@/lib/production-readiness/evidence";
import type { SafeProviderConfigurationState } from "@/lib/payments/providers/provider-config";
import { productionProcessors } from "@/lib/processors/production-loop";
import {
  computeLiveCommerceConfigDigest,
  type CommercialReleaseAuthorizationSnapshot,
} from "@/lib/runtime/commercial-release-authority";

const SHA = "255b94e0998dc1e65ca803a02ae048b18155f959";

function makeAuthorizedSnapshot(
  env: Record<string, string | undefined>,
  now: Date,
): CommercialReleaseAuthorizationSnapshot {
  return {
    authorized: true,
    status: "RELEASE_AUTHORIZED",
    reason: "AUTHORIZED",
    releaseSha: SHA,
    issuanceId: "issuance_capability_matrix_test_1",
    receiptId: "rcpt_capability_matrix_test_1",
    runtimeConfigDigest: computeLiveCommerceConfigDigest(env),
    deployments: {
      vercel: "dpl_cap_test_1",
      railwayWeb: "dep_web_cap_1",
      railwayOperations: "dep_ops_cap_1",
      railwayQuery: "dep_query_cap_1",
      railwayReleaseAuthority: "dep_ra_cap_1",
    },
    authorizedAt: new Date(now.getTime() - 60_000).toISOString(),
    authorizationExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    verifiedAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
    revoked: false,
  };
}

function paystackState(overrides: Partial<SafeProviderConfigurationState> = {}): SafeProviderConfigurationState {
  return {
    code: "PAYSTACK",
    configured: false,
    active: false,
    credentialVersionConfigured: false,
    sourceAddressTrustConfigured: true,
    itnVerificationImplemented: true,
    productionValidationApproved: false,
    environment: "not-configured",
    errorCategory: "CONFIGURATION",
    blockReason: "PROVIDER_DISABLED",
    ...overrides,
  };
}

function makeAcceptance(key: AcceptanceRecord["evidence"]["key"]): AcceptanceRecord {
  return {
    version: 1,
    status: "APPROVED",
    authorId: "author-1",
    approverId: "approver-2",
    approvedAt: "2026-11-15T09:00:00.000Z",
    evidence:
      key === "current_ci_certification"
        ? {
            kind: "CI",
            key,
            releaseSha: SHA,
            observedAt: "2026-11-15T08:00:00.000Z",
            expiresAt: "2026-12-15T08:00:00.000Z",
            evidenceReference: "ci-run-43665487349",
            reason: "Exact SHA CI certification passed.",
            runUrl: "https://github.com/analyticsmath/KT-Courier/actions/runs/43665487349",
            conclusion: "SUCCESS",
            skippedCriticalTests: 0,
            testsPassed: 5715,
          }
        : {
            kind: "LIVE",
            key: key as Exclude<typeof key, "current_ci_certification" | "production_deployment_sha_parity">,
            releaseSha: SHA,
            observedAt: "2026-11-15T08:00:00.000Z",
            expiresAt: "2026-12-15T08:00:00.000Z",
            evidenceReference: `live-auth-${key}`,
            reason: "Independent commercial signoff recorded.",
            genuineOperatorAcceptance: true,
            financialAuthorizationReference: `fin-auth-${key}`,
          },
  };
}

describe("Central Read-Only Capability Matrix (F08 / CR-162 / CR-165)", () => {
  it("distinguishes a real promotions code gap from unconfigured or locked capabilities", () => {
    const now = new Date("2026-11-15T10:00:00.000Z");
    const matrix = buildCapabilityMatrix({
      now,
      releaseSha: SHA,
      capabilities: [
        capability("database", "READY", "CONFIGURED", "DB ok", "ENGINEERING"),
        capability("redis", "READY", "CONFIGURED", "Redis ok", "ENGINEERING"),
        capability("email_provider", "BLOCKED_CONFIGURATION", "CONFIGURATION_MISSING", "No email key", "OPERATIONS"),
        capability("google_maps_browser", "BLOCKED_CONFIGURATION", "CONFIGURATION_MISSING", "No browser key", "OPERATIONS"),
        capability("google_maps_server", "BLOCKED_CONFIGURATION", "CONFIGURATION_MISSING", "No server key", "OPERATIONS"),
      ],
      paystack: paystackState(),
      acceptanceRecords: [],
      heartbeat: null,
      storeOrderPolicyActive: false,
      activePrivacyPolicyCount: 0,
      referralRewardIssuingEnabled: false,
      env: { NODE_ENV: "production" },
    });

    expect(matrix.length).toBeGreaterThanOrEqual(17);
    for (const row of matrix) {
      expect(row.sourceImplemented).toBe(true);
      expect(row.eligibleForLiveUse).toBe(false);
    }

    expect(matrix.find(row => row.key === "PROMOTIONS")).toMatchObject({ sourceImplemented: true, eligibleForLiveUse: false });

    const eft = matrix.find((r) => r.key === "PAYSTACK_EFT");
    expect(eft?.externalEntitlementApproved).toBe(false);
    expect(eft?.lastBlockerCode).toBe("PROVIDER_DISABLED");

    const refunds = matrix.find((r) => r.key === "PAYSTACK_REFUNDS_AND_TRANSFERS");
    expect(refunds?.externalEntitlementApproved).toBe(false);
    expect(refunds?.eligibleForLiveUse).toBe(false);
    expect(refunds?.lastBlockerCode).toBe("PAYSTACK_DISABLED");

    const email = matrix.find((r) => r.key === "NOTIFICATIONS_AND_EMAIL");
    expect(email?.runtimeConfigured).toBe(false);
    expect(email?.lastBlockerCode).toBe("EMAIL_PROVIDER_UNCONFIGURED");
  });

  it("distinguishes Card ready vs EFT unapproved on production runtime and preserves locked commercial modules", () => {
    const now = new Date("2026-11-15T10:00:00.000Z");
    const healthyHeartbeat = {
      observedAt: "2026-11-15T09:59:00.000Z",
      healthy: true,
      readinessBlockers: [],
      processors: productionProcessors.map((name) => ({ name, status: "IDLE", itemsRetried: 0 })),
    };
    const validMatrixEnv = {
      NODE_ENV: "production",
      KT_DATABASE_CLASSIFICATION: "production",
      KT_COMMERCE_ENABLED: "true",
      PAYSTACK_MODE: "live",
      PAYSTACK_SECRET_KEY: "sk_live_test_fixture_only",
      PAYSTACK_EFT_CHANNEL_ENABLED: "false",
      RAILWAY_GIT_COMMIT_SHA: SHA,
    };
    const matrix = buildCapabilityMatrix({
      now,
      releaseSha: SHA,
      capabilities: [
        capability("database", "READY", "CONFIGURED", "DB ok", "ENGINEERING"),
        capability("redis", "READY", "CONFIGURED", "Redis ok", "ENGINEERING"),
        capability("courier_services", "READY", "ACTIVE_SERVICES", "Services ok", "OPERATIONS"),
        capability("operational_coverage", "READY", "BOUNDARIES_CONFIGURED", "Coverage ok", "OPERATIONS"),
        capability("parcel_handling_policy", "READY", "ACTIVE_PARCEL_HANDLING_POLICY", "Contents ok", "OPERATIONS"),
        capability("parcel_profiles", "READY", "ACTIVE_PARCEL_PROFILES", "Profiles ok", "OPERATIONS"),
        capability("approved_commission_plan", "READY", "ACTIVE_COMMISSION_PLAN", "Commission ok", "FINANCE"),
        capability("marketplace_delivery_fee_matrix", "READY", "APPROVED_MARKETPLACE_COURIER_TARIFFS", "Tariffs ok", "OPERATIONS"),
        capability("paystack_webhook_processing", "READY", "PROCESSOR_HEALTHY", "Webhook ok", "ENGINEERING"),
        capability("payment_event_processor", "READY", "PROCESSOR_HEALTHY", "Event proc ok", "ENGINEERING"),
        capability("payment_integration_acceptance", "READY", "CURRENT_APPROVED_EVIDENCE", "Accepted", "FINANCE"),
        capability("vendor_onboarding_acceptance", "READY", "CURRENT_APPROVED_EVIDENCE", "Accepted", "OPERATIONS"),
        capability("google_maps_browser", "READY", "CONFIGURED", "Maps ok", "OPERATIONS"),
        capability("google_maps_server", "READY", "CONFIGURED", "Maps ok", "OPERATIONS"),
      ],
      paystack: paystackState({ configured: true, active: true, credentialVersionConfigured: true, environment: "production", errorCategory: "NONE", blockReason: null, productionValidationApproved: true }),
      acceptanceRecords: [makeAcceptance("current_ci_certification"), makeAcceptance("payment_integration_acceptance")],
      heartbeat: healthyHeartbeat,
      storeOrderPolicyActive: true,
      activePrivacyPolicyCount: 1,
      referralRewardIssuingEnabled: true,
      releaseAuthorization: makeAuthorizedSnapshot(validMatrixEnv, now),
      env: validMatrixEnv,
    });

    const card = matrix.find((r) => r.key === "PAYSTACK_CARD");
    expect(card).toMatchObject({
      sourceImplemented: true,
      isolatedTestPassSha: SHA,
      runtimeConfigured: true,
      externalEntitlementApproved: true,
      adminPolicyEffective: true,
      schedulerRegisteredAndHealthy: true,
      eligibleForLiveUse: true,
      lastBlockerCode: null,
    });

    const eft = matrix.find((r) => r.key === "PAYSTACK_EFT");
    expect(eft).toMatchObject({
      runtimeConfigured: true,
      externalEntitlementApproved: false,
      eligibleForLiveUse: false,
      lastBlockerCode: "PAYSTACK_EFT_CHANNEL_UNAPPROVED",
    });

    const subscriptions = matrix.find((r) => r.key === "SUBSCRIPTIONS");
    expect(subscriptions?.eligibleForLiveUse).toBe(false);
    expect(subscriptions?.lastBlockerCode).toBe("SUBSCRIPTIONS_CONSOLIDATED_VALIDATION_NOT_APPROVED");
  });

  it("reports the missing notification governance approval instead of the positive active-domain reason", () => {
    const matrix = buildCapabilityMatrix({
      now: new Date("2026-11-15T10:00:00.000Z"),
      releaseSha: SHA,
      capabilities: [
        capability("email_provider", "READY", "CONFIGURED", "Email is configured.", "OPERATIONS"),
        capability("notification_templates", "BLOCKED_HUMAN_APPROVAL", "DOMAIN_GOVERNANCE_APPROVAL_REQUIRED", "Template approval is missing.", "ADMIN_REVIEW"),
        capability("notification_recipient_policy", "BLOCKED_HUMAN_APPROVAL", "DOMAIN_GOVERNANCE_APPROVAL_REQUIRED", "Recipient approval is missing.", "ADMIN_REVIEW"),
        capability("notification_routes", "BLOCKED_HUMAN_APPROVAL", "DOMAIN_GOVERNANCE_APPROVAL_REQUIRED", "Route approval is missing.", "ADMIN_REVIEW"),
        capability("notification_domain_engineering", "READY", "NOTIFICATION_DOMAINS_ACTIVE", "Core notification domains are active.", "ENGINEERING"),
      ],
      paystack: paystackState(),
      acceptanceRecords: [],
      heartbeat: null,
      env: { NODE_ENV: "production", NOTIFICATION_PRODUCTION_VALIDATION_APPROVED: "true" },
    });

    expect(matrix.find((row) => row.key === "NOTIFICATIONS_AND_EMAIL")?.lastBlockerCode)
      .toBe("DOMAIN_GOVERNANCE_APPROVAL_REQUIRED");
  });

  it("requires current-release CI certification before a configured payment capability is live-eligible", () => {
    const now = new Date("2026-11-15T10:00:00.000Z");
    const healthyHeartbeat = {
      observedAt: "2026-11-15T09:59:00.000Z",
      healthy: true,
      readinessBlockers: [],
      processors: productionProcessors.map((name) => ({ name, status: "IDLE", itemsRetried: 0 })),
    };
    const matrix = buildCapabilityMatrix({
      now,
      releaseSha: SHA,
      capabilities: [
        capability("courier_services", "READY", "ACTIVE_SERVICES", "Services ok", "OPERATIONS"),
        capability("operational_coverage", "READY", "BOUNDARIES_CONFIGURED", "Coverage ok", "OPERATIONS"),
        capability("parcel_handling_policy", "READY", "ACTIVE_PARCEL_HANDLING_POLICY", "Contents ok", "OPERATIONS"),
        capability("paystack_webhook_processing", "READY", "PROCESSOR_HEALTHY", "Webhook ok", "ENGINEERING"),
        capability("payment_event_processor", "READY", "PROCESSOR_HEALTHY", "Event processor ok", "ENGINEERING"),
        capability("payment_integration_acceptance", "READY", "CURRENT_APPROVED_EVIDENCE", "Accepted", "FINANCE"),
      ],
      paystack: paystackState({ configured: true, active: true, credentialVersionConfigured: true, environment: "production", errorCategory: "NONE", blockReason: null, productionValidationApproved: true }),
      acceptanceRecords: [makeAcceptance("payment_integration_acceptance")],
      heartbeat: healthyHeartbeat,
      releaseAuthorization: makeAuthorizedSnapshot({
        NODE_ENV: "production",
        KT_DATABASE_CLASSIFICATION: "production",
        KT_COMMERCE_ENABLED: "true",
        PAYSTACK_MODE: "live",
        RAILWAY_GIT_COMMIT_SHA: SHA,
      }, now),
      env: { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", CHECKOUT_PUBLIC_ENABLED: "true", PAYSTACK_MODE: "live", RAILWAY_GIT_COMMIT_SHA: SHA },
    });
    const card = matrix.find((row) => row.key === "PAYSTACK_CARD");

    expect(card).toMatchObject({
      isolatedTestPassSha: null,
      eligibleForLiveUse: false,
      lastBlockerCode: "CURRENT_RELEASE_CI_CERTIFICATION_REQUIRED",
    });
  });

  it("does not advertise an expired CI approval as the isolated test SHA", () => {
    const now = new Date("2026-11-15T10:00:00.000Z");
    const expiredCi = makeAcceptance("current_ci_certification");
    expiredCi.evidence.expiresAt = "2026-11-14T08:00:00.000Z";
    const matrix = buildCapabilityMatrix({
      now,
      releaseSha: SHA,
      capabilities: [],
      paystack: paystackState(),
      acceptanceRecords: [expiredCi],
      heartbeat: null,
      env: { NODE_ENV: "production" },
    });

    expect(matrix.every((row) => row.isolatedTestPassSha === null)).toBe(true);
  });

  it("decouples healthy payment and store checkout capabilities from an unrelated loyalty or advertising retry backlog", () => {
    const now = new Date("2026-11-15T10:00:00.000Z");
    const degradedLoyaltyHeartbeat = {
      observedAt: "2026-11-15T09:59:00.000Z",
      healthy: false,
      readinessBlockers: ["PROCESSOR_RETRY_BACKLOG_RECONCILE_CUSTOMER_PARCEL_LOYALTY"],
      processors: productionProcessors.map((name) =>
        name === "reconcile-customer-parcel-loyalty"
          ? { name, status: "COMPLETED", itemsRetried: 2 }
          : { name, status: "IDLE", itemsRetried: 0 },
      ),
    };
    const validMatrixEnv = {
      NODE_ENV: "production",
      KT_DATABASE_CLASSIFICATION: "production",
      KT_COMMERCE_ENABLED: "true",
      PAYSTACK_MODE: "live",
      PAYSTACK_SECRET_KEY: "sk_live_test_fixture_only",
      RAILWAY_GIT_COMMIT_SHA: SHA,
    };
    const inputs = {
      now,
      releaseSha: SHA,
      capabilities: [
        capability("database", "READY", "CONFIGURED", "DB ok", "ENGINEERING"),
        capability("redis", "READY", "CONFIGURED", "Redis ok", "ENGINEERING"),
        capability("courier_services", "READY", "ACTIVE_SERVICES", "Services ok", "OPERATIONS"),
        capability("operational_coverage", "READY", "BOUNDARIES_CONFIGURED", "Coverage ok", "OPERATIONS"),
        capability("parcel_handling_policy", "READY", "ACTIVE_PARCEL_HANDLING_POLICY", "Contents ok", "OPERATIONS"),
        capability("parcel_profiles", "READY", "ACTIVE_PARCEL_PROFILES", "Profiles ok", "OPERATIONS"),
        capability("approved_commission_plan", "READY", "ACTIVE_COMMISSION_PLAN", "Courier commission ok", "FINANCE"),
        capability("marketplace_commission_plan_coverage", "READY", "MARKETPLACE_COMMISSION_SCOPE_COVERAGE_CURRENT", "Store commission plans ok", "FINANCE"),
        capability("marketplace_delivery_fee_matrix", "READY", "APPROVED_MARKETPLACE_COURIER_TARIFFS", "Tariffs ok", "OPERATIONS"),
        capability("paystack_webhook_processing", "READY", "PROCESSOR_HEALTHY", "Webhook ok", "ENGINEERING"),
        capability("payment_event_processor", "READY", "PROCESSOR_HEALTHY", "Event proc ok", "ENGINEERING"),
      ],
      paystack: paystackState({ configured: true, active: true, credentialVersionConfigured: true, environment: "production", errorCategory: "NONE", blockReason: null, productionValidationApproved: true }),
      acceptanceRecords: [makeAcceptance("current_ci_certification")],
      heartbeat: degradedLoyaltyHeartbeat,
      storeOrderPolicyActive: true,
      storefrontCertificationReady: true,
      releaseAuthorization: makeAuthorizedSnapshot(validMatrixEnv, now),
      env: validMatrixEnv,
    };
    const matrix = buildCapabilityMatrix(inputs);
    const emailBacklog = buildCapabilityMatrix({ ...inputs, heartbeat: {
      ...degradedLoyaltyHeartbeat, healthy: false, readinessBlockers: ["PROCESSOR_RETRY_BACKLOG_DELIVER_NOTIFICATIONS"],
      processors: productionProcessors.map(name => ({ name, status: "IDLE", itemsRetried: name === "deliver-notifications" ? 1 : 0 })),
    } });
    expect(emailBacklog.find(row => row.key === "STORE_CHECKOUT")?.eligibleForLiveUse).toBe(true);
    expect(emailBacklog.find(row => row.key === "PAYSTACK_CARD")?.eligibleForLiveUse).toBe(true);
    expect(emailBacklog.find(row => row.key === "NOTIFICATIONS_AND_EMAIL")?.schedulerRegisteredAndHealthy).toBe(false);

    expect(matrix.find((r) => r.key === "PAYSTACK_CARD")?.eligibleForLiveUse).toBe(true);
    expect(matrix.find((r) => r.key === "STORE_CHECKOUT")).toMatchObject({
      schedulerRegisteredAndHealthy: true,
      eligibleForLiveUse: true,
      lastBlockerCode: null,
    });
    expect(matrix.find((r) => r.key === "LOYALTY_AND_REFERRALS")?.schedulerRegisteredAndHealthy).toBe(false);
    expect(matrix.find((r) => r.key === "PROCESSOR_LOOP")).toMatchObject({
      schedulerRegisteredAndHealthy: false,
      lastBlockerCode: "PROCESSOR_RETRY_BACKLOG_RECONCILE_CUSTOMER_PARCEL_LOYALTY",
    });
  });
});


describe("Automated workflow evidence is not a commercial operating grant", () => {
  const now = new Date("2026-11-15T10:00:00.000Z");
  const env = { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", KT_COMMERCE_ENABLED: "true", PAYSTACK_MODE: "live", PAYSTACK_SECRET_KEY: "sk_live_test_fixture_only", RAILWAY_GIT_COMMIT_SHA: SHA };
  const caps = ["database", "redis", "courier_services", "operational_coverage", "parcel_profiles", "parcel_handling_policy", "payment_integration_acceptance", "paystack_webhook_processing", "payment_event_processor", "cod_policy", "cod_remittance", "settlement_workflow_engineering", "refund_workflow_engineering", "payout_workflow_engineering"].map(key => capability(key, "READY", "VERIFIED", "Fixture", "ENGINEERING"));
  const input = { now, releaseSha: SHA, capabilities: caps, paystack: paystackState({ configured: true, active: true, credentialVersionConfigured: true, environment: "production", errorCategory: "NONE", blockReason: null, productionValidationApproved: true }), acceptanceRecords: [], heartbeat: null, env };
  it("records only the current server-verified engineering SHA, without approving checkout or payouts", () => {
    const matrix = buildCapabilityMatrix({ ...input, verifiedEngineeringSha: SHA });
    expect(matrix.every(row => row.isolatedTestPassSha === SHA)).toBe(true);
    const missingHandling = buildCapabilityMatrix({ ...input, verifiedEngineeringSha: SHA, capabilities: caps.filter(row => row.key !== "parcel_handling_policy") });
    expect(missingHandling.find(row => row.key === "PAYSTACK_CARD")).toMatchObject({ eligibleForLiveUse: false, lastBlockerCode: "RELEASE_AUTHORIZATION_REQUIRED", adminPolicyEffective: false });
    for (const key of ["PAYSTACK_CARD", "PAYSTACK_REFUNDS_AND_TRANSFERS", "COD_DEPOSIT_AND_CASH"] as const) expect(matrix.find(row => row.key === key)?.eligibleForLiveUse).toBe(false);
    expect(buildCapabilityMatrix({ ...input, verifiedEngineeringSha: "a".repeat(40) }).every(row => row.isolatedTestPassSha === null)).toBe(true);
  });
  it("honors a real governed pause even with an authorized snapshot and green engineering", () => {
    const matrix = buildCapabilityMatrix({ ...input, verifiedEngineeringSha: SHA, releaseAuthorization: makeAuthorizedSnapshot(env, now), governedControlPaused: true });
    expect(matrix.find(row => row.key === "PAYSTACK_CARD")).toMatchObject({ eligibleForLiveUse: false, lastBlockerCode: "COMMERCIAL_ACTIVATION_PAUSED" });
    expect(matrix.find(row => row.key === "COD_DEPOSIT_AND_CASH")?.eligibleForLiveUse).toBe(false);
  });
});

it("keeps personal parcel card readiness independent of pending marketplace stores", () => {
  const now = new Date("2026-11-15T10:00:00.000Z");
  const healthyHeartbeat = {
    observedAt: "2026-11-15T09:59:00.000Z",
    healthy: true,
    readinessBlockers: [],
    processors: productionProcessors.map((name) => ({ name, status: "IDLE", itemsRetried: 0 })),
  };
  const validMatrixEnv = {
    NODE_ENV: "production",
    KT_DATABASE_CLASSIFICATION: "production",
    KT_COMMERCE_ENABLED: "true",
    PAYSTACK_MODE: "live",
    PAYSTACK_SECRET_KEY: "sk_live_test_fixture_only",
    RAILWAY_GIT_COMMIT_SHA: SHA,
  };
  const matrix = buildCapabilityMatrix({
    now,
    releaseSha: SHA,
    verifiedEngineeringSha: SHA,
    capabilities: [
      capability("database", "READY", "CONFIGURED", "DB ok", "ENGINEERING"),
      capability("redis", "READY", "CONFIGURED", "Redis ok", "ENGINEERING"),
      capability("courier_services", "READY", "ACTIVE_SERVICES", "Services ok", "OPERATIONS"),
      capability("operational_coverage", "READY", "BOUNDARIES_CONFIGURED", "Coverage ok", "OPERATIONS"),
      capability("parcel_handling_policy", "READY", "ACTIVE_PARCEL_HANDLING_POLICY", "Contents ok", "OPERATIONS"),
      capability("approved_commission_plan", "READY", "APPROVED_COURIER_COMMISSION_PLAN_CURRENT", "Courier plan ok", "FINANCE"),
      capability("marketplace_commission_plan_coverage", "BLOCKED_HUMAN_APPROVAL", "STORE_COMMISSION_PLAN_COVERAGE_INCOMPLETE", "A marketplace store requires an approved plan.", "FINANCE"),
      capability("marketplace_delivery_fee_matrix", "READY", "APPROVED_MARKETPLACE_COURIER_TARIFFS", "Tariffs ok", "OPERATIONS"),
      capability("paystack_webhook_processing", "READY", "PROCESSOR_HEALTHY", "Webhook ok", "ENGINEERING"),
      capability("payment_event_processor", "READY", "PROCESSOR_HEALTHY", "Event processor ok", "ENGINEERING"),
      capability("payment_integration_acceptance", "READY", "CURRENT_APPROVED_EVIDENCE", "Accepted", "FINANCE"),
    ],
    paystack: paystackState({ configured: true, active: true, credentialVersionConfigured: true, environment: "production", errorCategory: "NONE", blockReason: null, productionValidationApproved: true }),
    acceptanceRecords: [makeAcceptance("current_ci_certification"), makeAcceptance("payment_integration_acceptance")],
    heartbeat: healthyHeartbeat,
    storeOrderPolicyActive: true,
    storefrontCertificationReady: false,
    releaseAuthorization: makeAuthorizedSnapshot(validMatrixEnv, now),
    env: validMatrixEnv,
  });

  expect(matrix.find((row) => row.key === "PAYSTACK_CARD")?.eligibleForLiveUse).toBe(true);
  expect(matrix.find((row) => row.key === "STORE_CHECKOUT")).toMatchObject({
    eligibleForLiveUse: false,
    lastBlockerCode: "STORE_COMMISSION_PLAN_COVERAGE_INCOMPLETE",
  });
});

it("distinguishes a ready onboarding workflow from individual store certification", () => {
  const now = new Date("2026-11-15T10:00:00.000Z");
  const capabilities = ["database", "courier_services", "operational_coverage", "parcel_profiles", "google_maps_server", "vendor_onboarding_workflow_engineering"].map(key => capability(key, "READY", "VERIFIED", "Fixture", "ENGINEERING"));
  const input = { now, releaseSha: SHA, verifiedEngineeringSha: SHA, capabilities, paystack: paystackState(), acceptanceRecords: [], env: { NODE_ENV: "production" } };
  expect(buildCapabilityMatrix({ ...input, storefrontCertificationReady: false }).find(row => row.key === "STORE_GO_LIVE_CERTIFICATION")).toMatchObject({ eligibleForLiveUse: true, lastBlockerCode: null });
  expect(buildCapabilityMatrix({ ...input, storefrontCertificationReady: true }).find(row => row.key === "STORE_GO_LIVE_CERTIFICATION")?.eligibleForLiveUse).toBe(true);
});

it("does not conflate a paused public checkout with unavailable existing-liability operations", () => {
  const now = new Date("2026-11-15T10:00:00Z");
  const matrix = buildCapabilityMatrix({
    now, releaseSha: SHA, verifiedEngineeringSha: SHA,
    capabilities: [
      capability("refund_workflow_engineering", "READY", "VERIFIED", "Refund engineering", "ENGINEERING"),
      capability("payout_workflow_engineering", "READY", "VERIFIED", "Payout engineering", "ENGINEERING"),
    ],
    acceptanceRecords: [],
    paystack: paystackState({ configured: true, active: false, environment: "production", errorCategory: "NONE", blockReason: "CONSOLIDATED_VALIDATION_NOT_APPROVED" }),
    env: { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", KT_COMMERCE_ENABLED: "false", PAYSTACK_MODE: "live", PAYSTACK_SECRET_KEY: "sk_live_test_fixture_only", PAYMENT_APP_ORIGIN: "https://ktcouriers.com", WITHDRAWAL_PAYOUT_ENABLED: "true" },
    heartbeat: { observedAt: now.toISOString(), healthy: true, processors: productionProcessors.map(name => ({ name, status: "IDLE", itemsRetried: 0 })) },
  });
  expect(matrix.find(row => row.key === "PAYSTACK_CARD")).toMatchObject({
    runtimeConfigured: true, externalEntitlementApproved: false, eligibleForLiveUse: false, lastBlockerCode: "CHECKOUT_PUBLIC_DISABLED",
  });
  expect(matrix.find(row => row.key === "PAYSTACK_EFT")).toMatchObject({
    runtimeConfigured: true, externalEntitlementApproved: false, eligibleForLiveUse: false, lastBlockerCode: "PAYSTACK_EFT_CHANNEL_UNAPPROVED",
  });
  expect(matrix.find(row => row.key === "PAYSTACK_REFUNDS_AND_TRANSFERS")).toMatchObject({
    runtimeConfigured: true, externalEntitlementApproved: true, eligibleForLiveUse: true, lastBlockerCode: null,
  });
});
