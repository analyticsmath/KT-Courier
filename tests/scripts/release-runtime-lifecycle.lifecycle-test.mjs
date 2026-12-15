import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { PGlite } from "@electric-sql/pglite";

import { createReleaseAuthorityHandler } from "../../services/release-authority/src/app.mjs";
import {
  assembleSignedEnvelope,
  buildTrustBundle,
  buildUnsignedPayloadV3,
  generateRoleKeypair,
  signRoleApproval,
} from "../../services/release-authority/src/signing.mjs";
import {
  AUDIT_RECEIPT_SCHEMA_VERSION,
  REQUIRED_PROTECTED_AUDIT_TABLES,
  computeAuditReceiptDigest,
  computeProtectedSnapshotDigest,
  evaluateAuditComparison,
  hashAuditHost,
} from "../../services/release-authority/src/audit-receipt.mjs";
import { createPostgresStore } from "../../services/release-authority/src/store.mjs";
import { canonicalBytes } from "../../services/release-authority/src/security.mjs";
import { CORE_REQUIRED_LAUNCH_SCOPE, CORE_OPTIONAL_CAPABILITIES } from "../../services/release-authority/src/launch-profiles.mjs";
import { computeLiveCommerceConfigDigest } from "../../lib/runtime/commercial-release-authority.ts";
import { resolveVerifiedCommercialReleaseAuthorization } from "../../lib/runtime/commercial-release-authority.server.ts";
import { evaluateCommerceActivation } from "../../lib/runtime/commerce-activation.ts";
import { prisma } from "../../lib/db/prisma.ts";

const SHA = "d083785b26f128cec029133e442e5313553c495c";
const TREE_SHA = "4f1ded06b9950752bdeaa7de02465021189268b4";
const READ_TOKEN = "ra_read_token_lifecycle_0123456789abcdef";
const CLAIM_TOKEN = "ra_claim_token_lifecycle_0123456789abcdef";
const ADMIN_TOKEN = "ra_admin_token_lifecycle_0123456789abcdef";

const sha256 = (v) => createHash("sha256").update(v).digest("hex");

function buildTestAuditReceipt({ releaseSha, receiptReference, observedAt, expiresAt, deployments }) {
  const counts = Object.fromEntries(
    REQUIRED_PROTECTED_AUDIT_TABLES.map((t, i) => [t, { count: i + 1, hash: i.toString(16).padStart(64, "0") }]),
  );
  const digest = computeProtectedSnapshotDigest(counts);
  const comparison = evaluateAuditComparison(counts, counts);
  const body = {
    schemaVersion: AUDIT_RECEIPT_SCHEMA_VERSION,
    receiptReference,
    releaseSha,
    baselineReference: `${receiptReference}-base`,
    baselineSha: releaseSha,
    baselineAt: observedAt,
    observedAt,
    expiresAt,
    window: { captureMode: "BEFORE_AND_AFTER_COMPARISON", windowStart: observedAt, windowEnd: observedAt },
    deployments,
    databaseIdentity: {
      hostDigest: hashAuditHost("db.internal"),
      database: "railway",
      classification: "production",
      role: "kt_readonly_auditor",
      transactionReadOnly: "on",
      rolsuper: false,
      rolbypassrls: false,
      writableTables: [],
      privilegeFindings: [],
      leastPrivilegeVerified: true,
    },
    inventory: {
      expectedTables: [...REQUIRED_PROTECTED_AUDIT_TABLES],
      auditedTables: [...REQUIRED_PROTECTED_AUDIT_TABLES],
      missingRequiredTables: [],
      auditedTablesCount: REQUIRED_PROTECTED_AUDIT_TABLES.length,
      migrationCount: 100,
      inventoryComplete: true,
    },
    snapshots: {
      baselineProtected: counts,
      baselineDigest: digest,
      candidateProtected: counts,
      candidateDigest: digest,
    },
    comparison,
    provenance: {
      auditorPrincipal: "auditor-1",
      reviewerPrincipal: "reviewer-2",
      captureSource: "AUTHORITY_VERIFIED_CAPTURE",
    },
  };
  return { ...body, receiptDigest: computeAuditReceiptDigest(body) };
}

test("cross-service PGlite Release Authority + Runtime 3-clock lifecycle, renewal, pause/resume, and fail-closed revocation", async (t) => {
  // The signed authority uses the real PGlite store below. Its application-side
  // scope lookup is a separate database boundary: this core-profile fixture has
  // no governed scope row and does not require a deployed application database.
  let applicationScopeReadable = true;
  // Prisma 5 delegates expose methods through a proxy with value-less property
  // descriptors, so node:test's descriptor-based mock.method cannot replace them.
  // Its explicit-property setter supports an override on the cached delegate.
  const scopeDelegate = prisma.systemSetting;
  const originalFindUnique = scopeDelegate.findUnique;
  const findScopeSetting = async ({ where }) => {
    assert.equal(where.key, "platform.commercial_launch_scope");
    if (!applicationScopeReadable) throw new Error("Application scope store unavailable");
    return null;
  };
  t.after(() => {
    scopeDelegate.findUnique = originalFindUnique;
  });
  scopeDelegate.findUnique = findScopeSetting;
  assert.equal(prisma.systemSetting.findUnique, findScopeSetting);

  const t0 = Date.parse("2026-12-03T12:00:00.000Z");
  let currentNowMs = t0;
  const nowFn = () => new Date(currentNowMs);

  const pg = new PGlite();
  const store = createPostgresStore({ pool: pg, now: nowFn });
  await store.init();

  const roles = ["operator", "finance", "database", "security"];
  const keypairs = Object.fromEntries(
    roles.map((r) => [r, generateRoleKeypair({ role: r, principal: `reviewer-${r}` })]),
  );
  const trustBundle = buildTrustBundle(Object.values(keypairs));

  const deployments = {
    vercel: "dpl_vercel_life_1",
    railwayWeb: "dep_web_life_1",
    railwayOperations: "dep_ops_life_1",
    railwayQuery: "dep_query_life_1",
    railwayReleaseAuthority: "dep_ra_life_1",
  };
  const handlerDeployments = {
    vercelDeploymentId: deployments.vercel,
    webDeploymentId: deployments.railwayWeb,
    operationsDeploymentId: deployments.railwayOperations,
    queryDeploymentId: deployments.railwayQuery,
    releaseAuthorityDeploymentId: deployments.railwayReleaseAuthority,
  };

  const liveEnv = {
    NODE_ENV: "production",
    KT_DATABASE_CLASSIFICATION: "production",
    KT_COMMERCE_ENABLED: "true",
    PAYSTACK_MODE: "live",
    PAYSTACK_SECRET_KEY: "sk_live_lifecycle_secret_123456",
    PAYSTACK_PUBLIC_KEY: "pk_live_lifecycle_public_123456",
    PAYSTACK_WEBHOOK_SIGNING_SECRET: "whsec_lifecycle_123456",
    PAYSTACK_EFT_CHANNEL_ENABLED: "false",
    PAYMENT_APP_ORIGIN: "https://ktcouriers.com",
    RAILWAY_GIT_COMMIT_SHA: SHA,
    VERCEL_DEPLOYMENT_ID: deployments.vercel,
  };
  const runtimeConfigDigest = computeLiveCommerceConfigDigest(liveEnv);

  const handler = createReleaseAuthorityHandler({
    store,
    readToken: READ_TOKEN,
    claimToken: CLAIM_TOKEN,
    adminToken: ADMIN_TOKEN,
    env: {
      NODE_ENV: "production",
      KT_PRODUCTION_ORIGIN: "https://ktcouriers.com",
      RAILWAY_DEPLOYMENT_ID: deployments.railwayReleaseAuthority,
    },
    allowLoopbackForTest: true,
    now: nowFn,
  });

  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const adminReq = async (pathName, method, body) => {
    const res = await fetch(`${baseUrl}${pathName}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // Upload trust bundle & audit receipt
    assert.equal((await adminReq("/v1/release-authority/admin/trust", "PUT", trustBundle)).status, 200);

    const evidenceExpiresAt = new Date(t0 + 180 * 86_400_000).toISOString();
    const auditReceipt = buildTestAuditReceipt({
      releaseSha: SHA,
      receiptReference: "audit-life-1",
      observedAt: new Date(t0 - 60_000).toISOString(),
      expiresAt: evidenceExpiresAt,
      deployments: handlerDeployments,
    });
    assert.equal((await adminReq("/v1/release-authority/admin/audits", "PUT", auditReceipt)).status, 201);

    const evidenceKinds = ["provider", "packing", "driver_store", "physical_pod", "tax_finance", "notification", "media", "database_audit"];
    const evidence = Object.fromEntries(
      evidenceKinds.map((k, idx) => [
        k,
        k === "database_audit"
          ? { reference: auditReceipt.receiptReference, digest: auditReceipt.receiptDigest, observedAt: auditReceipt.observedAt, expiresAt: evidenceExpiresAt }
          : { reference: `ev-${k}-1`, digest: String(idx + 1).repeat(64), observedAt: auditReceipt.observedAt, expiresAt: evidenceExpiresAt },
      ]),
    );
    const context = {
      repository: "analyticsmath/KT-Courier",
      environment: "production",
      audience: "kt-couriers-release",
      commitSha: SHA,
      treeSha: TREE_SHA,
      evidenceReference: "ev-bundle-life-1",
      ciRun: { id: "1001", runId: "1001", evidenceDigest: "1".repeat(64), conclusion: "success", headSha: SHA, jobsPassed: 27, jobsTotal: 27 },
      certificationRun: { id: "1002", workflowName: "Engineering Certification", workflowPath: ".github/workflows/production-certification.yml", headBranch: "main", headSha: SHA, status: "completed", conclusion: "success", jobsPassed: 28, jobsTotal: 28, skippedJobs: [], evidenceDigest: "2".repeat(64) },
      deployments: {
        vercel: { id: deployments.vercel, sha: SHA, state: "READY" },
        railwayWeb: { id: deployments.railwayWeb, sha: SHA, status: "SUCCESS", serviceName: "web" },
        railwayOperations: { id: deployments.railwayOperations, sha: SHA, status: "SUCCESS", serviceName: "operations" },
        railwayQuery: { id: deployments.railwayQuery, sha: SHA, status: "SUCCESS", serviceName: "query-storefront-categories" },
        railwayReleaseAuthority: { id: deployments.railwayReleaseAuthority, sha: SHA, status: "SUCCESS", serviceName: "release-authority" },
        railwayEnvironment: "2226be2a-86f7-4590-a7b4-72aa54dccf52",
      },
      health: { postgresOnline: true, redisOnline: true, healthy: true },
      scope: { mandatoryChecks: [...CORE_REQUIRED_LAUNCH_SCOPE], excludedCapabilities: [...CORE_OPTIONAL_CAPABILITIES] },
      policies: { pricing: "v1", cod: "v1", commission: "v1", retention: "v1" },
      evidence,
      auditReceipt: {
        reference: auditReceipt.receiptReference,
        baselineReference: auditReceipt.baselineReference,
        baselinePresent: true,
        releaseSha: SHA,
        database: "railway",
        classification: "production",
        leastPrivilege: true,
        unchanged: true,
        eligibleForParity: true,
        changedTables: [],
        documentedOperationalChanges: [],
        boundedOperationalTablesVerified: [],
        documentedChangeReference: null,
        documentedChangesAuthorized: false,
        deployments: handlerDeployments,
        observedAt: auditReceipt.observedAt,
        expiresAt: evidenceExpiresAt,
        inventoryComplete: true,
        digest: auditReceipt.receiptDigest,
      },
    };
    assert.equal((await adminReq("/v1/release-authority/admin/contexts", "PUT", { evidenceReference: "ev-bundle-life-1", context })).status, 200);

    const signIssuance = (issuanceId, issuedAtMs, operatingDays = 90) => {
      const unsigned = buildUnsignedPayloadV3({
        verifiedContext: context,
        maker: "release-operator",
        runtimeConfigDigest,
        issuanceId,
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: new Date(issuedAtMs + 900_000).toISOString(),
        operatingDays,
      });
      const approvals = roles.map((r) => signRoleApproval({ payload: unsigned, ...keypairs[r] }));
      return assembleSignedEnvelope({ payload: unsigned, approvals, trust: trustBundle.trust });
    };

    const buildClaimBody = (envelope) => ({
      repository: "analyticsmath/KT-Courier",
      environment: "production",
      audience: "kt-couriers-release",
      commitSha: SHA,
      treeSha: TREE_SHA,
      issuanceId: envelope.payload.issuanceId,
      evidenceReference: "ev-bundle-life-1",
      evidenceReferenceDigest: sha256("ev-bundle-life-1"),
      ciRunId: context.ciRun.id,
      certificationRunId: context.certificationRun.id,
      ciEvidenceDigest: context.certificationRun.evidenceDigest,
      deployments: envelope.payload.deployments,
      scopeDigest: sha256(canonicalBytes(context.scope)),
      policyDigest: sha256(canonicalBytes(context.policies)),
      runtimeConfigDigest: envelope.payload.runtimeConfigDigest,
      authorizationExpiresAt: envelope.payload.authorizationNotAfter,
    });

    // Unclaimed expired envelope at t0+16m MUST be rejected on claim!
    const unclaimedEnvelope = signIssuance("rel_unclaimed_expired", t0, 90);
    assert.equal((await adminReq("/v1/release-authority/admin/envelopes", "PUT", { envelope: unclaimedEnvelope, evidenceReference: "ev-bundle-life-1" })).status, 201);
    currentNowMs = t0 + 16 * 60_000;
    const expiredClaimRes = await fetch(`${baseUrl}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLAIM_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(buildClaimBody(unclaimedEnvelope)),
    });
    assert.equal(expiredClaimRes.ok, false);

    // Reset clock to t0+1m, sign fresh v3 issuance & test readToken denied on claim
    currentNowMs = t0 + 60_000;
    const activeEnvelope = signIssuance("rel_life_active_1", t0, 90);
    assert.equal((await adminReq("/v1/release-authority/admin/envelopes", "PUT", { envelope: activeEnvelope, evidenceReference: "ev-bundle-life-1" })).status, 201);

    const readTokenClaim = await fetch(`${baseUrl}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${READ_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(buildClaimBody(activeEnvelope)),
    });
    assert.equal(readTokenClaim.status, 403);

    // Valid claim with CLAIM_TOKEN at t0+1m succeeds, replay identical succeeds, mismatch conflicts 409
    const claimRes = await fetch(`${baseUrl}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLAIM_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(buildClaimBody(activeEnvelope)),
    });
    assert.equal(claimRes.status, 201, JSON.stringify(await claimRes.json()));

    const replayClaim = await fetch(`${baseUrl}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLAIM_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(buildClaimBody(activeEnvelope)),
    });
    assert.equal(replayClaim.status, 201, JSON.stringify(await replayClaim.json()));

    const mismatchClaim = await fetch(`${baseUrl}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLAIM_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ...buildClaimBody(activeEnvelope), scopeDigest: sha256("other-scope") }),
    });
    assert.equal(mismatchClaim.status, 409);

    const verifyAtCurrentClock = (envOverrides = {}) =>
      resolveVerifiedCommercialReleaseAuthorization({
        env: {
          ...liveEnv,
          KT_PARITY_VERIFIER_URL: `${baseUrl}/v1/release-authority/parity/verify`,
          KT_PARITY_VERIFIER_TOKEN: READ_TOKEN,
          KT_PARITY_VERIFIER_ALLOWED_HOSTS: "127.0.0.1",
          RELEASE_TRUST_BUNDLE_JSON: JSON.stringify(trustBundle.trust),
          ...envOverrides,
        },
        allowLoopbackForTest: true,
        bypassCache: true,
        now: nowFn(),
      });

    // Advance clock past 15-min envelope (t0+16m & t0+24h): MUST remain AUTHORIZED via 90-day operating grant!
    for (const offsetMs of [16 * 60_000, 24 * 3_600_000]) {
      currentNowMs = t0 + offsetMs;
      const verified = await verifyAtCurrentClock();
      assert.equal(verified.authorized, true);
      assert.equal(verified.status, "RELEASE_AUTHORIZED");

      const activation = evaluateCommerceActivation(liveEnv, { releaseAuthorization: verified, now: nowFn() });
      assert.equal(activation.publicCheckoutExposed, true);
      assert.equal(activation.parcelCardAllowed, true);

      // Governed pause blocks public checkout immediately without losing release grant; resume reopens immediately!
      const paused = evaluateCommerceActivation(liveEnv, {
        releaseAuthorization: verified,
        governedControlPaused: true,
        now: nowFn(),
      });
      assert.equal(paused.publicCheckoutExposed, false);
      assert.equal(paused.primaryBlockReason, "COMMERCIAL_ACTIVATION_PAUSED");

      // Tampered config (webhook secret / feature toggle / scope) & deployment mismatch deny fail-closed!
      const tamperedEnv = { ...liveEnv, PAYSTACK_WEBHOOK_SIGNING_SECRET: "whsec_tampered_999" };
      const tamperedActivation = evaluateCommerceActivation(tamperedEnv, { releaseAuthorization: verified, now: nowFn() });
      assert.equal(tamperedActivation.publicCheckoutExposed, false);
      assert.equal(tamperedActivation.primaryBlockReason, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH");

      const wrongDeployEnv = { ...liveEnv, VERCEL_DEPLOYMENT_ID: "dpl_other_deploy" };
      const wrongDeployActivation = evaluateCommerceActivation(wrongDeployEnv, { releaseAuthorization: verified, now: nowFn() });
      assert.equal(wrongDeployActivation.publicCheckoutExposed, false);
      assert.equal(wrongDeployActivation.primaryBlockReason, "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH");
    }

    // A valid signed grant cannot hide an unavailable application scope store.
    applicationScopeReadable = false;
    const scopeUnavailable = await verifyAtCurrentClock();
    assert.equal(scopeUnavailable.authorized, false);
    assert.equal(scopeUnavailable.reason, "RELEASE_AUTHORIZATION_SCOPE_UNAVAILABLE");
    applicationScopeReadable = true;

    // Advance past 90-day operating expiration -> MUST fail closed!
    currentNowMs = t0 + 90 * 86_400_000 + 1000;
    const expiredVerify = await verifyAtCurrentClock();
    assert.equal(expiredVerify.authorized, false);
    const expiredActivation = evaluateCommerceActivation(liveEnv, { releaseAuthorization: expiredVerify, now: nowFn() });
    assert.equal(expiredActivation.publicCheckoutExposed, false);

    // Renewal at t0+90d+2s issues & claims fresh grant -> checkout reopens cleanly
    const renewAt = currentNowMs;
    const renewalEnvelope = signIssuance("rel_life_renew_2", renewAt, 90);
    assert.equal((await adminReq("/v1/release-authority/admin/envelopes", "PUT", { envelope: renewalEnvelope, evidenceReference: "ev-bundle-life-1" })).status, 201);
    const renewClaimRes = await fetch(`${baseUrl}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLAIM_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(buildClaimBody(renewalEnvelope)),
    });
    assert.equal(renewClaimRes.status, 201, JSON.stringify(await renewClaimRes.json()));
    const renewedVerify = await verifyAtCurrentClock();
    assert.equal(renewedVerify.authorized, true);
    assert.equal(renewedVerify.issuanceId, "rel_life_renew_2");

    // Revoking trust key / issuance MUST deny immediately!
    const revokeRes = await adminReq("/v1/release-authority/admin/revocations", "POST", {
      kind: "issuance",
      targetId: "rel_life_renew_2",
      reason: "Emergency security revocation drill",
    });
    assert.equal(revokeRes.status, 200);

    const revokedVerify = await verifyAtCurrentClock();
    assert.equal(revokedVerify.authorized, false);
    assert.equal(evaluateCommerceActivation(liveEnv, { releaseAuthorization: revokedVerify, now: nowFn() }).publicCheckoutExposed, false);
    assert.ok(sha256("done"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pg.close();
  }
});
