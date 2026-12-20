import {
  PARCEL_DIGITAL_PROFILE,
  MARKETPLACE_DIGITAL_PROFILE, MARKETPLACE_DIGITAL_MANDATORY_CHECKS, MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES, MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS,
  PARCEL_DIGITAL_MANDATORY_CHECKS,
  PARCEL_DIGITAL_EXCLUDED_CAPABILITIES,
  PARCEL_DIGITAL_ALLOWED_OPERATIONS,
} from "../../services/release-authority/src/launch-profiles.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

import { authorizeProductionRelease } from "../../scripts/verify-release-authorization.mjs";
import { createReleaseAuthorityHandler } from "../../services/release-authority/src/app.mjs";
import { collectVerifiedReleaseContext, verifyCiRemote } from "../../services/release-authority/src/collectors.mjs";
import {
  assembleSignedEnvelope,
  buildTrustBundle,
  buildUnsignedPayloadV2,
  buildUnsignedPayloadV3,
  generateRoleKeypair,
  signRoleApproval,
} from "../../services/release-authority/src/signing.mjs";
import {
  AUDIT_RECEIPT_SCHEMA_VERSION,
  REQUIRED_PROTECTED_AUDIT_TABLES,
  REVIEWED_EMPTY_TABLE_MIGRATION,
  computeAuditReceiptDigest,
  computeProtectedSnapshotDigest,
  evaluateAuditComparison,
  hashAuditHost,
  verifyAuditReceipt,
} from "../../services/release-authority/src/audit-receipt.mjs";
import { createDurableFileStore, createPostgresStore } from "../../services/release-authority/src/store.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function buildMockUpstreamFetch(commitSha, treeSha, deploymentOverrides = {}) {
  const vercelProjectId = "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2";
  const vercelTeamId = "team_0IBgTAc3EsQ6Pgloay5fuKHN";
  const railwayWorkspaceId = "d78f5691-74cb-4f7f-bc96-782611125fd6";
  const railwayProjectId = "14cc12dd-23eb-43f0-8ecc-8282ec877607";
  const railwayEnvironmentId = deploymentOverrides.railwayEnvironmentId ?? "00aab0cc-d724-4632-90ec-2a4832a45b13";
  const railwayWebId = deploymentOverrides.railwayWebId ?? "545fd6ec-13d6-4d33-9f31-073f1ea3440e";
  const railwayOperationsId = deploymentOverrides.railwayOperationsId ?? "98beae70-56e2-426f-87e2-955c56fda0e5";
  const railwayQueryId = deploymentOverrides.railwayQueryId ?? "266e4ccf-ac8e-4bff-8362-a925597debe0";
  const railwayReleaseAuthorityId = deploymentOverrides.railwayReleaseAuthorityId ?? "d931ef12-ad8c-4188-aa79-a087ce91260d";
  const certJobs = [
    "quality",
    "postgres (docker:migration-smoke)",
    "postgres (test:integration:auth)",
    "postgres (test:integration:permissions)",
    "postgres (test:integration:orders)",
    "postgres (test:integration:pricing)",
    "postgres (test:integration:dispatch)",
    "postgres (test:integration:cross-module)",
    "postgres (test:integration:driver-operations)",
    "postgres (test:integration:ledger)",
    "postgres (test:integration:payment-foundation)",
    "postgres (test:integration:refunds)",
    "postgres (test:integration:withdrawals)",
    "postgres (test:integration:store-earnings)",
    "postgres (test:integration:driver-earnings)",
    "postgres (test:integration:marketplace-checkout)",
    "postgres (test:integration:store-orders)",
    "postgres (test:integration:storefront)",
    "postgres (test:integration:catalog)",
    "postgres (test:integration:closure)",
    "postgres (docker:gate4)",
    "redis-and-recovery",
    "recovery",
    "browser",
    "qa-operational",
    "browser-mobile-keyboard",
    "Phase 2 automated engineering verification (not live launch approval)",
    "Release authorization status (informational)",
  ].map((name) => ({ name, conclusion: "success" }));
  const requiredArtifacts = [
    "certification-quality",
    ...Array.from({ length: 20 }, (_, i) => `postgres-${i}`),
    "certification-redis-and-recovery",
    "certification-recovery",
    "browser-evidence",
    "certification-browser-reports",
    "certification-qa-operational",
    "certification-mobile-keyboard",
    "phase2-automated-engineering",
  ];

  const ciJobs = [
    "quality",
    "container-build",
    "migration-smoke",
    "pricing-integration",
    "dispatch-integration",
    "cross-module-integration",
    "ledger-integration",
    "Phase 1 Release-Critical Verification (Paystack, Invariants, Security, Processors, Refunds)",
    "Phase 1 PostgreSQL Webhook Concurrency Integration",
    "docker-runtime",
  ].map((name) => ({ name, conclusion: "success" }));

  return async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith(`/git/commits/${commitSha}`)) {
      return new Response(JSON.stringify({ tree: { sha: treeSha } }), { status: 200 });
    }
    if (target.includes("/app/installations/999/access_tokens")) {
      return new Response(JSON.stringify({ token: "ghs_mock_app_token" }), { status: 201 });
    }
    if (target.endsWith("/actions/runs/45352739658")) {
      return new Response(
        JSON.stringify({
          repository: { full_name: "analyticsmath/KT-Courier" },
          head_sha: commitSha,
          head_branch: "main",
          path: ".github/workflows/ci.yml",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
        }),
        { status: 200 },
      );
    }
    if (target.endsWith("/actions/runs/45352739746")) {
      return new Response(
        JSON.stringify({
          repository: { full_name: "analyticsmath/KT-Courier" },
          head_sha: commitSha,
          head_branch: "main",
          path: ".github/workflows/production-certification.yml",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
        }),
        { status: 200 },
      );
    }
    if (target.includes("/actions/runs/45352739658/attempts/1/jobs")) {
      return new Response(JSON.stringify({ total_count: ciJobs.length, jobs: ciJobs }), { status: 200 });
    }
    if (target.includes("/actions/runs/45352739746/attempts/1/jobs")) {
      return new Response(JSON.stringify({ total_count: certJobs.length, jobs: certJobs }), { status: 200 });
    }
    if (target.includes("/actions/workflows/ci.yml/runs")) {
      return new Response(JSON.stringify({
        workflow_runs: [{
          id: 45352739658,
          repository: { full_name: "analyticsmath/KT-Courier" },
          path: ".github/workflows/ci.yml",
          head_sha: commitSha,
          head_branch: "main",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
        }],
      }), { status: 200 });
    }
    if (target.includes(`/actions/runs/45352739746/artifacts`) && !target.endsWith("/zip")) {
      return new Response(JSON.stringify({ artifacts: requiredArtifacts.map((name, index) => ({
        name,
        expired: false,
        archive_download_url: `https://api.github.com/repos/analyticsmath/KT-Courier/actions/artifacts/${index + 1}/zip`,
      })) }), { status: 200 });
    }
    if (target.endsWith("/actions/artifacts/1/zip")) {
      return new Response(buildStoredZip("reports/test-coverage.json", JSON.stringify({ numPassedTests: 5933 })), { status: 200 });
    }
    if (target.includes("api.vercel.com/v13/deployments/dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR")) {
      return new Response(
        JSON.stringify({
          id: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
          projectId: vercelProjectId,
          ownerId: vercelTeamId,
          readyState: "READY",
          target: "production",
          meta: { githubCommitSha: commitSha },
        }),
        { status: 200 },
      );
    }
    if (target.includes("api.vercel.com/v4/aliases/ktcouriers.com")) {
      const aliasUrl = new URL(target);
      return new Response(
        JSON.stringify({
          alias: "ktcouriers.com",
          projectId: aliasUrl.searchParams.get("projectId") === vercelProjectId ? vercelProjectId : "prj_unrelated",
          deploymentId: deploymentOverrides.vercelAliasDeploymentId ?? "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
          deletedAt: null,
        }),
        { status: 200 },
      );
    }
    if (target.includes("backboard.railway.com/graphql/v2")) {
      const requestBody = JSON.parse(String(init.body ?? "{}"));
      const variables = requestBody.variables ?? {};
      const isWorkspaceProjectQuery = String(requestBody.query ?? "").includes("WorkspaceProjects");
      const isProjectEnvironmentQuery = String(requestBody.query ?? "").includes("ProjectEnvironments");
      const isEnvironmentDeploymentQuery = String(requestBody.query ?? "").includes("ProductionEnvironmentDeployments");
      return new Response(
        JSON.stringify({
          data: {
            ...(isWorkspaceProjectQuery ? {
              projects: {
                edges: [{ node: { id: variables.workspaceId === railwayWorkspaceId ? deploymentOverrides.railwayWorkspaceProjectId ?? railwayProjectId : "project-outside-workspace" } }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            } : {}),
            ...(isProjectEnvironmentQuery ? {
              environments: {
                edges: [{ node: { id: variables.projectId === railwayProjectId ? deploymentOverrides.railwayProjectEnvironmentId ?? railwayEnvironmentId : "environment-outside-project" } }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            } : {}),
            ...(isEnvironmentDeploymentQuery ? {
              environment: {
                id: variables.environmentId === railwayEnvironmentId ? railwayEnvironmentId : "environment-not-found",
                name: "production",
                serviceInstances: {
                  edges: [
                    { node: { serviceName: "web", latestDeployment: { id: railwayWebId, status: "SUCCESS", meta: { commitHash: deploymentOverrides.railwayWebSha ?? commitSha } } } },
                    { node: { serviceName: "operations", latestDeployment: { id: railwayOperationsId, status: "SUCCESS", meta: { commitHash: commitSha } } } },
                    { node: { serviceName: "query-storefront-categories", latestDeployment: { id: railwayQueryId, status: "SUCCESS", meta: { commitHash: commitSha } } } },
                    { node: { serviceName: "release-authority", latestDeployment: { id: railwayReleaseAuthorityId, status: "SUCCESS", meta: { commitHash: deploymentOverrides.railwayReleaseAuthoritySha ?? commitSha } } } },
                  ],
                },
              },
            } : {}),
          },
        }),
        { status: 200 },
      );
    }
    if (target.endsWith("/api/infrastructure/ready")) {
      return new Response(
        JSON.stringify({ status: "ready", database: "reachable", redis: "connected" }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };
}

function buildStoredZip(entryName, body) {
  const name = Buffer.from(entryName, "utf8");
  const content = Buffer.from(body, "utf8");
  const local = Buffer.alloc(30 + name.length + content.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  content.copy(local, 30 + name.length);

  const centralDirectory = Buffer.alloc(46 + name.length);
  centralDirectory.writeUInt32LE(0x02014b50, 0);
  centralDirectory.writeUInt16LE(20, 4);
  centralDirectory.writeUInt16LE(20, 6);
  centralDirectory.writeUInt16LE(0, 10);
  centralDirectory.writeUInt32LE(content.length, 20);
  centralDirectory.writeUInt32LE(content.length, 24);
  centralDirectory.writeUInt16LE(name.length, 28);
  centralDirectory.writeUInt32LE(0, 42);
  name.copy(centralDirectory, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, centralDirectory, end]);
}

function buildDomainInputs(nowMs, commitSha, receiptReference = `audit-${commitSha.slice(0, 8)}-001`) {
  const snapshots = Object.fromEntries(
    REQUIRED_PROTECTED_AUDIT_TABLES.map((table, i) => [
      table,
      { count: i + 1, hash: i.toString(16).padStart(64, "0") },
    ]),
  );
  const snapDigest = computeProtectedSnapshotDigest(snapshots);
  const baselineAt = new Date(nowMs - 20 * 60_000).toISOString();
  const observedAt = new Date(nowMs - 5 * 60_000).toISOString();
  const expiresAt = new Date(nowMs + 30 * 60_000).toISOString();
  const receiptBody = {
    schemaVersion: AUDIT_RECEIPT_SCHEMA_VERSION,
    receiptReference,
    releaseSha: commitSha,
    baselineReference: `${receiptReference}-base`,
    baselineSha: commitSha,
    baselineAt,
    observedAt,
    expiresAt,
    window: {
      captureMode: "BEFORE_AND_AFTER_COMPARISON",
      windowStart: baselineAt,
      windowEnd: observedAt,
    },
    deployments: {
      vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
      webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
      operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
      queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
      releaseAuthorityDeploymentId: "d931ef12-ad8c-4188-aa79-a087ce91260d",
    },
    databaseIdentity: {
      database: "kt_prod",
      role: "kt_audit_ro",
      classification: "production",
      hostDigest: hashAuditHost("db.internal:5432"),
      transactionReadOnly: "on",
      rolsuper: false,
      rolbypassrls: false,
      writableTables: [],
      leastPrivilegeVerified: true,
      privilegeFindings: [],
    },
    inventory: {
      requiredTablesCount: REQUIRED_PROTECTED_AUDIT_TABLES.length,
      auditedTablesCount: REQUIRED_PROTECTED_AUDIT_TABLES.length,
      missingRequiredTables: [],
      inventoryComplete: true,
      migrationCount: 132,
      latestMigration: "20261125000000_parity_evidence_correction",
    },
    snapshots: {
      baselineDigest: snapDigest,
      candidateDigest: snapDigest,
      baselineProtected: snapshots,
      candidateProtected: snapshots,
    },
    comparison: evaluateAuditComparison(snapshots, snapshots),
    provenance: {
      auditorPrincipal: "ops-auditor-01",
      reviewerPrincipal: null,
      captureSource: "DEDICATED_READONLY_CLI",
    },
  };
  const auditReceipt = { ...receiptBody, receiptDigest: computeAuditReceiptDigest(receiptBody) };

  const evidence = Object.fromEntries(
    ["provider", "packing", "driver_store", "physical_pod", "tax_finance", "notification", "media", "database_audit"].map((k) => [
      k,
      k === "database_audit"
        ? {
            reference: auditReceipt.receiptReference,
            digest: auditReceipt.receiptDigest,
            observedAt,
            expiresAt,
          }
        : {
            reference: `ev-${k}-001`,
            digest: sha256(`ev-${k}-001`),
            observedAt,
            expiresAt,
          },
    ]),
  );
  return {
    evidence,
    policies: { cod: "cod-v2", commission: "comm-v2", retention: "ret-v2" },
    auditReceipt,
  };
}

test("release authority recomputes reviewed empty-table migration evidence, not a caller's parity claim", () => {
  const now = Date.parse("2026-12-20T05:30:00Z");
  const releaseSha = "a".repeat(40);
  const migration = REVIEWED_EMPTY_TABLE_MIGRATION;
  const { auditReceipt: receipt } = buildDomainInputs(now, releaseSha);
  const before = receipt.snapshots.baselineProtected;
  const after = { ...before, [migration.table]: { count: 0, hash: sha256("") } };
  receipt.baselineSha = "b".repeat(40);
  receipt.databaseIdentity.dbObservedAt = receipt.observedAt;
  const window = { baselineMigrationCount: 144, baselineLatestMigration: migration.previous,
    baselineDbObservedAt: receipt.baselineAt, candidateMigrationCount: 145,
    candidateLatestMigration: migration.name, candidateDbObservedAt: receipt.observedAt };
  Object.assign(receipt.inventory, { auditedTablesCount: Object.keys(after).length,
    migrationCount: 145, latestMigration: migration.name, baselineMigrationCount: 144,
    baselineLatestMigration: migration.previous, baselineDbObservedAt: receipt.baselineAt });
  receipt.snapshots.candidateProtected = after;
  receipt.snapshots.candidateDigest = computeProtectedSnapshotDigest(after);
  receipt.provenance.reviewerPrincipal = "security-reviewer-02";
  receipt.comparison = evaluateAuditComparison(before, after, {
    releaseSha, migrationWindow: window, documentedChangesAuthorized: true,
    documentedOperationalChanges: [migration.table], documentedChangeReference: "CHANGE-add-review",
    documentedChangeReason: "Independently reviewed additive-only migration.",
    boundedOperationalEvidence: { reviewedAdditiveMigration: {
      releaseSha, table: migration.table, migrationName: migration.name, checksum: migration.checksum,
      baselineDigest: receipt.snapshots.baselineDigest, candidateDigest: receipt.snapshots.candidateDigest,
      finishedAt: new Date(now - 10 * 60_000).toISOString(),
    } },
  });
  receipt.receiptDigest = computeAuditReceiptDigest(receipt);
  assert.equal(verifyAuditReceipt(receipt, { nowMs: now }).comparison.eligibleForParity, true);
  for (const mutate of [
    r => { r.provenance.reviewerPrincipal = null; },
    r => { r.comparison.boundedOperationalEvidence.reviewedAdditiveMigration.checksum = "f".repeat(64); },
    r => { r.inventory.migrationCount++; },
    r => { r.comparison.boundedOperationalEvidence.reviewedAdditiveMigration.finishedAt = r.baselineAt; },
    r => { r.comparison.boundedOperationalEvidence.reviewedAdditiveMigration.releaseSha = "c".repeat(40); },
  ]) {
    const bad = structuredClone(receipt);
    mutate(bad);
    bad.receiptDigest = computeAuditReceiptDigest(bad);
    assert.throws(() => verifyAuditReceipt(bad, { nowMs: now }), /snapshot diff|protected tables changed/i);
  }
});

async function exerciseFullServiceLifecycle(store, { name, parcel = false, marketplace = false }) {
  const scoped = parcel || marketplace;
  const expectedLaunchProfile = marketplace ? MARKETPLACE_DIGITAL_PROFILE : parcel ? PARCEL_DIGITAL_PROFILE : "CORE_PLATFORM";
  const now = new Date("2026-11-24T12:00:00.000Z");
  let currentNow = now;
  const commitSha = "07a5f71a482f32e93d6f211fe99961e024fc9551";
  const treeSha = "2222222222222222222222222222222222222222";
  const evidenceReference = "rel-auth-2026-11-24-live-01";
  const readToken = "read_bearer_token_for_service_test_001";
  const claimToken = "claim_bearer_token_for_service_test_003";
  const adminToken = "admin_bearer_token_for_service_test_002";

  const keys = {
    operator: generateRoleKeypair({ role: "operator", principal: "ops-signer-01" }),
    finance: generateRoleKeypair({ role: "finance", principal: "fin-signer-01" }),
    database: generateRoleKeypair({ role: "database", principal: "db-signer-01" }),
    security: generateRoleKeypair({ role: "security", principal: "sec-signer-01" }),
  };
  const { trust, trustSha256 } = buildTrustBundle(Object.values(keys));

  await store.init();
  const handler = createReleaseAuthorityHandler({
    store,
    readToken,
    claimToken,
    adminToken,
    now: () => currentNow,
    allowLoopbackForTest: true,
    fetchImpl: buildMockUpstreamFetch(commitSha, treeSha),
    env: {
      GITHUB_RELEASE_READ_TOKEN: "ghp_service_collector_token",
      VERCEL_TOKEN: "vercel_service_collector_token",
      VERCEL_TEAM_ID: "team_0IBgTAc3EsQ6Pgloay5fuKHN",
      VERCEL_PROJECT_ID: "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2",
      RAILWAY_OAUTH_ACCESS_TOKEN: "railway_service_collector_token",
      RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
      KT_PRODUCTION_ORIGIN: "https://127.0.0.1",
    },
  });

  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const outDir = mkdtempSync(path.join(os.tmpdir(), "kt-ra-svc-"));

  try {
    // 1. Public liveness works, admin routes reject read token
    const healthRes = await fetch(`${origin}/healthz`);
    assert.equal(healthRes.status, 200);
    const anonymousConfig = await fetch(`${origin}/v1/release-authority/provider-configuration`);
    assert.equal(anonymousConfig.status, 401);
    const configResponse = await fetch(`${origin}/v1/release-authority/provider-configuration`, {
      headers: { authorization: `Bearer ${readToken}` },
    });
    assert.equal(configResponse.status, 200);
    assert.deepEqual(await configResponse.json(), {
      github: "CONFIGURED_UNVERIFIED", vercel: "CONFIGURED_UNVERIFIED",
      railway: "TEMPORARY_ACCESS_TOKEN", authorizesCommercialLaunch: false,
    });
    const forbiddenAdmin = await fetch(`${origin}/v1/release-authority/admin/trust`, {
      method: "PUT",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ trust }),
    });
    assert.equal(forbiddenAdmin.status, 403);

    // 2. Admin uploads trust bundle + runs collector -> gets verified context
    const putTrustRes = await fetch(`${origin}/v1/release-authority/admin/trust`, {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ trust }),
    });
    assert.equal(putTrustRes.status, 200);

    const { evidence, policies, auditReceipt } = buildDomainInputs(now.getTime(), commitSha, `audit-${name}-001`);
    const scope = scoped ? {
      mandatoryChecks: [...(marketplace ? MARKETPLACE_DIGITAL_MANDATORY_CHECKS : PARCEL_DIGITAL_MANDATORY_CHECKS)],
      excludedCapabilities: [...(marketplace ? MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES : PARCEL_DIGITAL_EXCLUDED_CAPABILITIES)],
    } : undefined;
    if (scoped) {
      delete policies.cod;
      policies.launch_scope = "commercial_launch_scope:7";
      if (marketplace) policies.store_operational_policy = "store_policy:4";
    }

    // Unpersisted boolean audit claims in /admin/collect must fail closed
    const collectWithoutAuditRes = await fetch(`${origin}/v1/release-authority/admin/collect`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        commitSha,
        evidenceReference,
        ciRunId: 45352739658,
        certificationRunId: 45352739746,
        vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
        webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
        operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
        queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
        policies,
        scope,
        evidence,
        auditReceipt: { releaseSha: commitSha, protectedDataUnchanged: true, leastPrivilege: true },
      }),
    });
    assert.equal(collectWithoutAuditRes.ok, false, `${name}: expected unpersisted audit collect to reject`);

    // Extend domain evidence + audit expiry to cover 30-day operating test assertions
    const thirtyDaysLaterIso = new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString();
    for (const evEntry of Object.values(evidence)) {
      evEntry.expiresAt = thirtyDaysLaterIso;
    }
    auditReceipt.expiresAt = thirtyDaysLaterIso;
    auditReceipt.receiptDigest = computeAuditReceiptDigest(auditReceipt);

    const putAuditRes = await fetch(`${origin}/v1/release-authority/admin/audits`, {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ receipt: auditReceipt }),
    });
    assert.equal(putAuditRes.status, 201, `${name}: ingesting verified audit receipt failed`);

    const getAuditRes = await fetch(`${origin}/v1/release-authority/audits/${encodeURIComponent(auditReceipt.receiptReference)}`, {
      headers: { authorization: `Bearer ${readToken}` },
    });
    assert.equal(getAuditRes.status, 200);

    const collectRes = await fetch(`${origin}/v1/release-authority/admin/collect`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        commitSha,
        evidenceReference,
        ciRunId: 45352739658,
        certificationRunId: 45352739746,
        vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
        webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
        operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
        queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
        policies,
        scope,
        evidence,
        auditReference: auditReceipt.receiptReference,
      }),
    });
    assert.equal(collectRes.status, 201, `${name}: admin collect failed`);
    const { context } = await collectRes.json();
    assert.equal(context.treeSha, treeSha);
    assert.equal(context.launchProfile, expectedLaunchProfile);
    assert.equal(context.launchScopeVersion, scoped ? 7 : null);

    // 3. Offline 4-role human signing ceremony (never stored on server) — v3 binds runtimeConfigDigest + authorizationNotAfter
    const testConfigDigest = "c".repeat(64);
    const unsignedPayload = buildUnsignedPayloadV3({
      verifiedContext: context,
      maker: "release-maker-01",
      runtimeConfigDigest: testConfigDigest,
      operatingDays: 30,
      issuanceId: `issuance-${name}-20261124-0001`,
      issuedAt: new Date(now.getTime() - 2 * 60_000).toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
    });
    const approvals = Object.values(keys).map((k) =>
      signRoleApproval({
        payload: unsignedPayload,
        role: k.role,
        principal: k.principal,
        keyId: k.keyId,
        privateKeyPem: k.privateKeyPem,
      }),
    );
    const envelope = assembleSignedEnvelope({
      payload: unsignedPayload,
      approvals,
      trust,
      nowMs: now.getTime(),
    });

    const putEnvRes = await fetch(`${origin}/v1/release-authority/admin/envelopes`, {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ evidenceReference, envelope }),
    });
    assert.equal(putEnvRes.status, 201);

    // 3b. Read bearer token MUST be rejected from /issuances/claim
    const readTokenClaimRes = await fetch(`${origin}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ issuanceId: unsignedPayload.issuanceId, commitSha, treeSha }),
    });
    assert.equal(readTokenClaimRes.status, 403, `${name}: readToken must never be accepted for /issuances/claim`);
    assert.equal((await readTokenClaimRes.json()).code, "CLAIM_FORBIDDEN_FOR_READ_TOKEN");

    // 4. Missing config digest on verify refuses 400; valid config digest before claim refuses 409
    const missingConfigVerify = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, releaseSha: commitSha }),
    });
    assert.equal(missingConfigVerify.status, 400);
    assert.equal((await missingConfigVerify.json()).code, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH");

    const beforeClaimRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, releaseSha: commitSha, runtimeConfigDigest: testConfigDigest }),
    });
    assert.equal(beforeClaimRes.status, 409, `${name}: unclaimed release must refuse`);
    assert.equal((await beforeClaimRes.json()).code, "RELEASE_AUTHORIZATION_NOT_FOUND");

    // A claim must bind the caller's intended profile before consuming the
    // single-use issuance. Omitting it retains legacy full-core semantics.
    const refusedClaimProfiles = [
      scoped ? "CORE_PLATFORM" : PARCEL_DIGITAL_PROFILE,
      ...(scoped ? [undefined, marketplace ? PARCEL_DIGITAL_PROFILE : MARKETPLACE_DIGITAL_PROFILE] : []),
    ];
    for (const refusedProfile of refusedClaimProfiles) {
      const mismatchedClaimRes = await fetch(`${origin}/v1/release-authority/issuances/claim`, {
        method: "POST",
        headers: { authorization: `Bearer ${claimToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          issuanceId: unsignedPayload.issuanceId,
          commitSha,
          treeSha,
          runtimeConfigDigest: testConfigDigest,
          ...(refusedProfile === undefined ? {} : { expectedLaunchProfile: refusedProfile }),
        }),
      });
      assert.equal(mismatchedClaimRes.status, 409, `${name}: claim profile must match the signed scope`);
      assert.equal((await mismatchedClaimRes.json()).code, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH");
    }

    const authResult = await authorizeProductionRelease({
      releaseSha: commitSha,
      workflowSha: commitSha,
      sourceSha: commitSha,
      treeSha,
      evidenceReference,
      now,
      outputDir: outDir,
      allowLoopbackForTest: true,
      env: {
        RELEASE_AUTHORITY_ORIGIN: origin,
        RELEASE_AUTHORITY_ALLOWED_ORIGIN: origin,
        RELEASE_AUTHORITY_TOKEN: readToken,
        RELEASE_AUTHORITY_CLAIM_TOKEN: claimToken,
        RELEASE_AUTHORITY_TRUST_SHA256: trustSha256,
        RELEASE_RUNTIME_CONFIG_DIGEST: testConfigDigest,
      },
    });
    assert.equal(authResult.releaseAuthorized, true, `${name}: expected authorized`);
    assert.equal(authResult.status, "RELEASE_AUTHORIZED");
    assert.ok(authResult.receiptId.startsWith("rcpt_"));
    assert.equal(authResult.deployments.railwayReleaseAuthority, "d931ef12-ad8c-4188-aa79-a087ce91260d");

    // 4b. Verify live commercial activation continues cleanly at t0+16m AND t0+24h AFTER 15m envelope expires!
    for (const offsetMs of [0, 16 * 60_000, 24 * 60 * 60_000]) {
      currentNow = new Date(now.getTime() + offsetMs);
      const verifyAtOffset = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
        body: JSON.stringify({ expectedLaunchProfile,
          releaseSha: commitSha,
          runtimeConfigDigest: testConfigDigest,
          expectedDeployments: authResult.deployments,
        }),
      });
      assert.equal(verifyAtOffset.status, 200, `${name}: expected verified authorization at offset ${offsetMs}ms`);
    }
    currentNow = now;
    const verifyValidRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile,
        releaseSha: commitSha,
        runtimeConfigDigest: testConfigDigest,
        expectedDeployments: authResult.deployments,
      }),
    });
    assert.equal(verifyValidRes.status, 200, `${name}: expected verified authorization`);
    const verifyValidBody = await verifyValidRes.json();
    assert.equal(verifyValidBody.authorized, true);
    assert.equal(verifyValidBody.status, "RELEASE_AUTHORIZED");
    assert.equal(verifyValidBody.issuanceId, authResult.issuanceId);
    assert.equal(verifyValidBody.receiptId, authResult.receiptId);
    assert.equal(verifyValidBody.runtimeConfigDigest, testConfigDigest);
    assert.equal(verifyValidBody.launchProfile, expectedLaunchProfile);
    assert.equal(verifyValidBody.launchScopeVersion, scoped ? 7 : null);
    assert.deepEqual(verifyValidBody.allowedOperations, marketplace ? MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS : parcel ? PARCEL_DIGITAL_ALLOWED_OPERATIONS : null);
    const wrongProfileRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        releaseSha: commitSha, runtimeConfigDigest: testConfigDigest,
        expectedLaunchProfile: scoped ? "CORE_PLATFORM" : PARCEL_DIGITAL_PROFILE,
      }),
    });
    assert.equal(wrongProfileRes.status, 409);
    assert.equal((await wrongProfileRes.json()).code, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH");
    if (scoped) {
      const implicitCoreRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
        body: JSON.stringify({ releaseSha: commitSha, runtimeConfigDigest: testConfigDigest }),
      });
      assert.equal(implicitCoreRes.status, 409, "Absent profile must not accept parcel authority as full core");
    }
    assert.ok(Date.parse(verifyValidBody.authorizationExpiresAt) > currentNow.getTime() + 20 * 24 * 60 * 60_000);

    const wrongConfigRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile,
        releaseSha: commitSha,
        runtimeConfigDigest: "d".repeat(64),
      }),
    });
    assert.equal(wrongConfigRes.status, 409);
    assert.equal((await wrongConfigRes.json()).code, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH");

    const wrongShaRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, releaseSha: "f".repeat(40), issuanceId: authResult.issuanceId, runtimeConfigDigest: testConfigDigest }),
    });
    assert.equal(wrongShaRes.status, 409);
    assert.equal((await wrongShaRes.json()).code, "RELEASE_AUTHORIZATION_SHA_MISMATCH");

    const wrongDeployRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile,
        releaseSha: commitSha,
        runtimeConfigDigest: testConfigDigest,
        expectedDeployments: { ...authResult.deployments, railwayReleaseAuthority: "different-ra-id" },
      }),
    });
    assert.equal(wrongDeployRes.status, 409);
    assert.equal((await wrongDeployRes.json()).code, "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH");

    const wrongReceiptRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile,
        releaseSha: commitSha,
        runtimeConfigDigest: testConfigDigest,
        receiptId: "rcpt_forged_or_replayed_000",
      }),
    });
    assert.equal(wrongReceiptRes.status, 409);
    assert.equal((await wrongReceiptRes.json()).code, "RELEASE_AUTHORIZATION_REPLAYED");

    currentNow = new Date(Date.parse(verifyValidBody.authorizationExpiresAt) + 1_000);
    const expiredAuthRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, releaseSha: commitSha, runtimeConfigDigest: testConfigDigest }),
    });
    assert.equal(expiredAuthRes.status, 409);
    assert.equal((await expiredAuthRes.json()).code, "RELEASE_AUTHORIZATION_EXPIRED");
    currentNow = now;

    // 5. Idempotent lost-response retry on exact same claim returns existing receipt; differing claim request rejects 409
    const idempotentRetry = await fetch(`${origin}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, issuanceId: unsignedPayload.issuanceId, commitSha, treeSha, runtimeConfigDigest: testConfigDigest }),
    });
    assert.equal(idempotentRetry.status, 201);
    const idempotentBody = await idempotentRetry.json();
    assert.equal(idempotentBody.idempotentReplay, true);
    assert.equal(idempotentBody.receiptId, authResult.receiptId);

    const conflictingClaimRes = await fetch(`${origin}/v1/release-authority/issuances/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, issuanceId: unsignedPayload.issuanceId, commitSha, treeSha, runtimeConfigDigest: "e".repeat(64) }),
    });
    assert.equal(conflictingClaimRes.status, 409);

    // Historical v2 envelope check remains available for migration reference
    assert.equal(buildUnsignedPayloadV2({ verifiedContext: context, maker: "release-maker-01" }).version, 2);

    // 6. Revocation of a key/evidence immediately blocks fresh issuance and invalidates existing authorization
    const revRes = await fetch(`${origin}/v1/release-authority/admin/revocations`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "evidence_reference", targetId: evidenceReference, reason: "Post-release rotation drill" }),
    });
    assert.equal(revRes.status, 200);
    const afterRevRes = await authorizeProductionRelease({
      releaseSha: commitSha,
      workflowSha: commitSha,
      sourceSha: commitSha,
      treeSha,
      evidenceReference,
      now,
      outputDir: outDir,
      allowLoopbackForTest: true,
      env: {
        RELEASE_AUTHORITY_ORIGIN: origin,
        RELEASE_AUTHORITY_ALLOWED_ORIGIN: origin,
        RELEASE_AUTHORITY_TOKEN: readToken,
        RELEASE_AUTHORITY_CLAIM_TOKEN: claimToken,
        RELEASE_AUTHORITY_TRUST_SHA256: trustSha256,
      },
    });
    assert.equal(afterRevRes.releaseAuthorized, false);
    assert.equal(afterRevRes.reason, "EVIDENCE_REVOKED");

    const verifyAfterRevRes = await fetch(`${origin}/v1/release-authority/authorizations/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${readToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedLaunchProfile, releaseSha: commitSha, runtimeConfigDigest: testConfigDigest }),
    });
    assert.equal(verifyAfterRevRes.status, 410);
    assert.equal((await verifyAfterRevRes.json()).code, "RELEASE_AUTHORIZATION_REVOKED");
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    rmSync(outDir, { recursive: true, force: true });
  }
}

test("services/release-authority executes end-to-end via durable file store and real Postgres SQL (PGlite)", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "kt-ra-filestore-"));
  const db = new PGlite();
  try {
    const fileStore = createDurableFileStore(dataDir);
    await exerciseFullServiceLifecycle(fileStore, { name: "filestore" });

    const pgStore = createPostgresStore({ pool: db });
    await exerciseFullServiceLifecycle(pgStore, { name: "postgres" });

    // Confirm collector utility requires persisted verified audit receipt and exports clean verified snapshot
    const commitSha = "07a5f71a482f32e93d6f211fe99961e024fc9551";
    const treeSha = "2222222222222222222222222222222222222222";
    const directInputs = buildDomainInputs(Date.parse("2026-11-24T12:00:00.000Z"), commitSha, "audit-direct-collect-01");
    await pgStore.putAuditReceipt({
      receipt: directInputs.auditReceipt,
      ingestedBy: "test-collector",
      ingestedAt: "2026-11-24T11:58:00.000Z",
    });

    await assert.rejects(
      () =>
        collectVerifiedReleaseContext(
          {
            commitSha,
            evidenceReference: "collect-direct-no-store",
            ciRunId: 45352739658,
            certificationRunId: 45352739746,
            vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
            webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
            operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
            queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
            ...directInputs,
            auditReference: directInputs.auditReceipt.receiptReference,
          },
          {
            env: {
              GITHUB_RELEASE_READ_TOKEN: "ghp_tok",
              VERCEL_TOKEN: "ver_tok",
              VERCEL_TEAM_ID: "team_0IBgTAc3EsQ6Pgloay5fuKHN",
              VERCEL_PROJECT_ID: "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2",
              RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
              RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
              KT_PRODUCTION_ORIGIN: "https://127.0.0.1",
            },
            allowLoopbackForTest: true,
            fetchImpl: buildMockUpstreamFetch(commitSha, treeSha),
          },
        ),
      (err) => err?.code === "AUDIT_STORE_UNAVAILABLE",
    );

    const directCollectionParams = {
      commitSha,
      evidenceReference: "collect-direct-01",
      ciRunId: 45352739658,
      certificationRunId: 45352739746,
      vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
      webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
      operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
      queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
      ...directInputs,
      auditReference: directInputs.auditReceipt.receiptReference,
    };
    const directCollectionOptions = {
      store: pgStore,
      now: () => new Date("2026-11-24T12:00:00.000Z"),
      env: {
        GITHUB_RELEASE_READ_TOKEN: "ghp_tok",
        VERCEL_TOKEN: "ver_tok",
        VERCEL_TEAM_ID: "team_0IBgTAc3EsQ6Pgloay5fuKHN",
        VERCEL_PROJECT_ID: "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2",
        RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
        RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
        KT_PRODUCTION_ORIGIN: "https://127.0.0.1",
      },
      allowLoopbackForTest: true,
      fetchImpl: buildMockUpstreamFetch(commitSha, treeSha),
    };
    const collected = await collectVerifiedReleaseContext(directCollectionParams, directCollectionOptions);
    assert.equal(collected.deployments.railwayQuery.serviceName, "query-storefront-categories");
    assert.equal(collected.deployments.railwayReleaseAuthority.serviceName, "release-authority");
    assert.equal(collected.deployments.railwayReleaseAuthority.id, directCollectionOptions.env.RAILWAY_DEPLOYMENT_ID);
    assert.equal(collected.deployments.railwayReleaseAuthority.sha, commitSha);
    assert.equal(collected.deployments.vercel.activeAlias, "ktcouriers.com");
    assert.deepEqual(collected.deployments.railwayScope, {
      workspaceId: "d78f5691-74cb-4f7f-bc96-782611125fd6",
      projectId: "14cc12dd-23eb-43f0-8ecc-8282ec877607",
      environmentId: "00aab0cc-d724-4632-90ec-2a4832a45b13",
      environmentName: "production",
    });
    assert.equal(collected.auditReceipt.reference, directInputs.auditReceipt.receiptReference);
    assert.equal(collected.auditReceipt.leastPrivilege, true);

    await assert.rejects(
      () => collectVerifiedReleaseContext(directCollectionParams, {
        ...directCollectionOptions,
        fetchImpl: buildMockUpstreamFetch(commitSha, treeSha, { vercelAliasDeploymentId: "dpl_historical_success" }),
      }),
      (err) => err?.code === "DEPLOYMENT_PARITY_MISMATCH",
    );
    await assert.rejects(
      () => collectVerifiedReleaseContext(directCollectionParams, {
        ...directCollectionOptions,
        fetchImpl: buildMockUpstreamFetch(commitSha, treeSha, { railwayProjectEnvironmentId: "wrong-environment" }),
      }),
      (err) => err?.code === "DEPLOYMENT_PARITY_MISMATCH",
    );
    await assert.rejects(
      () => collectVerifiedReleaseContext(directCollectionParams, {
        ...directCollectionOptions,
        fetchImpl: buildMockUpstreamFetch(commitSha, treeSha, { railwayWorkspaceProjectId: "project-outside-workspace" }),
      }),
      (err) => err?.code === "DEPLOYMENT_PARITY_MISMATCH",
    );
    await assert.rejects(
      () => collectVerifiedReleaseContext(directCollectionParams, {
        ...directCollectionOptions,
        fetchImpl: buildMockUpstreamFetch(commitSha, treeSha, { railwayWebSha: "b".repeat(40) }),
      }),
      (err) => err?.code === "DEPLOYMENT_PARITY_MISMATCH",
    );
    await assert.rejects(
      () => collectVerifiedReleaseContext(directCollectionParams, {
        ...directCollectionOptions,
        fetchImpl: buildMockUpstreamFetch(commitSha, treeSha, { railwayReleaseAuthoritySha: "b".repeat(40) }),
      }),
      (err) => err?.code === "DEPLOYMENT_PARITY_MISMATCH",
    );
    await assert.rejects(
      () => collectVerifiedReleaseContext(directCollectionParams, {
        ...directCollectionOptions,
        env: { ...directCollectionOptions.env, VERCEL_PROJECT_ID: "prj_unrelated" },
      }),
      (err) => err?.code === "DEPLOYMENT_PARITY_MISMATCH",
    );

    // Confirm restricted GitHub App access can verify artifacts without a fine-grained PAT.
    const { privateKey: appPrivateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const collectedWithoutPat = await collectVerifiedReleaseContext(
      {
        commitSha,
        evidenceReference: "collect-direct-no-pat",
        ciRunId: 45352739658,
        certificationRunId: 45352739746,
        vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
        webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
        operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
        queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
        ...directInputs,
        auditReference: directInputs.auditReceipt.receiptReference,
      },
      {
        store: pgStore,
        now: () => new Date("2026-11-24T12:00:00.000Z"),
        env: {
          VERCEL_TOKEN: "ver_tok",
          VERCEL_TEAM_ID: "team_0IBgTAc3EsQ6Pgloay5fuKHN",
          VERCEL_PROJECT_ID: "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2",
          RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
          RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
          KT_PRODUCTION_ORIGIN: "https://127.0.0.1",
          GITHUB_APP_ID: "424242",
          GITHUB_APP_INSTALLATION_ID: "999",
          GITHUB_APP_PRIVATE_KEY: appPrivateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        },
        allowLoopbackForTest: true,
        fetchImpl: buildMockUpstreamFetch(commitSha, treeSha),
      },
    );
    assert.equal(collectedWithoutPat.ciRun.mandatoryJobsSucceeded, true);
    assert.equal(collectedWithoutPat.certificationRun.jobsPassed, 28);
  } finally {
    await db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("POST /v1/release-authority/ci/verify requires artifact ZIP evidence and verifies exact CI without a fine-grained PAT", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "kt-ra-ci-verify-"));
  const fileStore = createDurableFileStore(dataDir);
  const sha = "a".repeat(40);
  const certRunId = 45984912077;
  const ciRunId = 45984912265;
  let primaryCiJobs = [
    "quality",
    "container-build",
    "migration-smoke",
    "pricing-integration",
    "dispatch-integration",
    "cross-module-integration",
    "ledger-integration",
    "Phase 1 Release-Critical Verification (Paystack, Invariants, Security, Processors, Refunds)",
    "Phase 1 PostgreSQL Webhook Concurrency Integration",
    "docker-runtime",
  ].map((name) => ({ name, conclusion: "success" }));
  const certJobs = [
    "quality",
    "postgres (docker:migration-smoke)",
    "postgres (test:integration:auth)",
    "postgres (test:integration:permissions)",
    "postgres (test:integration:orders)",
    "postgres (test:integration:pricing)",
    "postgres (test:integration:dispatch)",
    "postgres (test:integration:cross-module)",
    "postgres (test:integration:driver-operations)",
    "postgres (test:integration:ledger)",
    "postgres (test:integration:payment-foundation)",
    "postgres (test:integration:refunds)",
    "postgres (test:integration:withdrawals)",
    "postgres (test:integration:store-earnings)",
    "postgres (test:integration:driver-earnings)",
    "postgres (test:integration:marketplace-checkout)",
    "postgres (test:integration:store-orders)",
    "postgres (test:integration:storefront)",
    "postgres (test:integration:catalog)",
    "postgres (test:integration:closure)",
    "postgres (docker:gate4)",
    "redis-and-recovery",
    "recovery",
    "browser",
    "qa-operational",
    "browser-mobile-keyboard",
    "Phase 2 automated engineering verification (not live launch approval)",
    "Release authorization status (informational)",
  ].map((name) => ({ name, conclusion: "success" }));

  const requiredArtifacts = [
    "certification-quality",
    ...Array.from({ length: 20 }, (_, i) => `postgres-${i}`),
    "certification-redis-and-recovery",
    "certification-recovery",
    "browser-evidence",
    "certification-browser-reports",
    "certification-qa-operational",
    "certification-mobile-keyboard",
    "phase2-automated-engineering",
  ];
  let artifactsList = requiredArtifacts.map((name, idx) => ({
    name,
    expired: false,
    archive_download_url: `https://api.github.com/repos/analyticsmath/KT-Courier/actions/artifacts/${idx + 1}/zip`,
  }));

  const seenAuthHeaders = [];
  const qualityZip = buildStoredZip("reports/test-coverage.json", JSON.stringify({ numPassedTests: 5933 }));
  const fetchImpl = async (url, init) => {
    seenAuthHeaders.push(init?.headers?.authorization ?? null);
    const target = String(url);
    if (target.includes("/app/installations/777/access_tokens")) {
      return new Response(JSON.stringify({ token: "ghs_app_tok_e06" }), { status: 201 });
    }
    if (target.endsWith(`/actions/runs/${certRunId}`)) {
      return new Response(
        JSON.stringify({
          repository: { full_name: "analyticsmath/KT-Courier" },
          head_sha: sha,
          head_branch: "main",
          path: ".github/workflows/production-certification.yml",
          status: "completed",
          conclusion: "success",
          updated_at: "2026-11-27T08:00:00Z",
          run_attempt: 1,
        }),
        { status: 200 },
      );
    }
    if (target.includes(`/actions/runs/${certRunId}/attempts/1/jobs`)) {
      return new Response(JSON.stringify({ total_count: certJobs.length, jobs: certJobs }), { status: 200 });
    }
    if (target.includes("/actions/workflows/ci.yml/runs")) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            { id: ciRunId, repository: { full_name: "analyticsmath/KT-Courier" }, path: ".github/workflows/ci.yml", head_sha: sha, head_branch: "main", status: "completed", conclusion: "success", run_attempt: 1 },
          ],
        }),
        { status: 200 },
      );
    }
    if (target.includes(`/actions/runs/${ciRunId}/attempts/1/jobs`)) {
      return new Response(JSON.stringify({ total_count: primaryCiJobs.length, jobs: primaryCiJobs }), { status: 200 });
    }
    if (target.includes(`/actions/runs/${certRunId}/artifacts`) && !target.endsWith("/zip")) {
      return new Response(JSON.stringify({ artifacts: artifactsList }), { status: 200 });
    }
    if (target.endsWith("/zip")) {
      if (init?.headers?.authorization === "Bearer ghs_app_tok_e06") {
        return new Response(qualityZip, { status: 200 });
      }
      return new Response(JSON.stringify({ message: "Requires auth" }), { status: 401 });
    }
    return new Response("not found", { status: 404 });
  };

  const handler = createReleaseAuthorityHandler({
    store: fileStore,
    readToken: "ra_read_tok_e06_0123456789",
    adminToken: "ra_admin_tok_e06_0123456789",
    env: {},
    fetchImpl,
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/v1/release-authority/ci/verify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ra_read_tok_e06_0123456789",
      },
      body: JSON.stringify({ runId: String(certRunId), releaseSha: sha }),
    });
    assert.equal(res.status, 409);
    assert.equal(seenAuthHeaders.every((h) => h === null), true);

    // GitHub App installation token exchange path (without fine-grained PAT)
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const appResult = await verifyCiRemote(
      { runId: String(certRunId), releaseSha: sha },
      {
        env: {
          GITHUB_APP_ID: "424242",
          GITHUB_APP_INSTALLATION_ID: "777",
          GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        },
        fetchImpl,
      },
    );
    assert.equal(appResult.primaryCiVerified, true);
    assert.equal(appResult.artifactsVerified, true);
    assert.equal(appResult.artifactDownloadVerified, true);
    assert.equal(appResult.artifactDownloadStatus, "VERIFIED");
    assert.equal(appResult.verifiedTestsPassed, 5933);

    const deniedArtifactFetch = async (url, init) => {
      if (String(url).endsWith("/zip")) {
        return new Response(JSON.stringify({ message: "Requires auth" }), { status: 401 });
      }
      return fetchImpl(url, init);
    };
    await assert.rejects(
      () => verifyCiRemote(
        { runId: String(certRunId), releaseSha: sha },
        {
          env: {
            GITHUB_APP_ID: "424242",
            GITHUB_APP_INSTALLATION_ID: "777",
            GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          },
          fetchImpl: deniedArtifactFetch,
        },
      ),
      (err) => err?.code === "CI_VERIFICATION_MISMATCH" && err?.status === 409,
    );

    // Missing required artifact MUST fail closed with 409
    artifactsList = artifactsList.filter((a) => a.name !== "certification-recovery");
    await assert.rejects(
      () => verifyCiRemote({ runId: String(certRunId), releaseSha: sha }, { env: {}, fetchImpl }),
      (err) => err?.code === "CI_VERIFICATION_MISMATCH" && err?.status === 409,
    );
    artifactsList = requiredArtifacts.map((name, idx) => ({
      name,
      expired: false,
      archive_download_url: `https://api.github.com/repos/analyticsmath/KT-Courier/actions/artifacts/${idx + 1}/zip`,
    }));

    // Skipped primary CI job MUST fail closed with 409
    primaryCiJobs = primaryCiJobs.map((j, idx) => (idx === 0 ? { ...j, conclusion: "skipped" } : j));
    await assert.rejects(
      () => verifyCiRemote({ runId: String(certRunId), releaseSha: sha }, { env: {}, fetchImpl }),
      (err) => err?.code === "CI_VERIFICATION_MISMATCH" && err?.status === 409,
    );
  } finally {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("audit comparison rejects undocumented or unverified NotificationEventIntent and MarketplaceCart changes", () => {
  const before = {
    NotificationEventIntent: { count: 10, hash: "1".repeat(64) },
    MarketplaceCart: { count: 2, hash: "2".repeat(64) },
  };
  const after = {
    NotificationEventIntent: { count: 12, hash: "3".repeat(64) },
    MarketplaceCart: { count: 3, hash: "4".repeat(64) },
  };
  const rejected = evaluateAuditComparison(before, after, {
    documentedOperationalChanges: ["NotificationEventIntent", "MarketplaceCart"],
    documentedChangeReference: "CHG-2026-1128-RA",
    documentedChangeReason: "Without bounded evidence these tables cannot be approved.",
    documentedChangesAuthorized: true,
  });
  assert.equal(rejected.eligibleForParity, false);
  assert.deepEqual(rejected.unexpectedChangedTables, ["MarketplaceCart", "NotificationEventIntent"]);

  const approved = evaluateAuditComparison(before, after, {
    documentedOperationalChanges: ["NotificationEventIntent", "MarketplaceCart"],
    documentedChangeReference: "CHG-2026-1128-RA",
    documentedChangeReason: "Verified escalation intents and empty guest carts.",
    documentedChangesAuthorized: true,
    boundedOperationalEvidence: {
      NotificationEventIntent: {
        schemaAvailable: true,
        countDelta: 2,
        verifiedNewRowsCount: 2,
        disallowedNewRowsCount: 0,
        allowedCategories: [{ sourceAuthority: "ADMIN_ALERT", eventType: "UNASSIGNED_ORDER_ESCALATED", count: 2 }],
      },
      MarketplaceCart: {
        schemaAvailable: true,
        countDelta: 1,
        verifiedEmptyGuestCartsCount: 1,
        disallowedTouchedRowsCount: 0,
        allOwnerTypeGuest: true,
        allStatusActive: true,
        allCustomerUserIdNull: true,
        allUnconvertedAndUnmerged: true,
        allZeroItemsAndGroups: true,
      },
    },
  });
  assert.equal(approved.eligibleForParity, true);
  assert.deepEqual(approved.unexpectedChangedTables, []);
});

test("parcel-only signed operating authority preserves audit, signature, expiry, revocation and scope boundaries", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "kt-ra-parcel-"));
  try {
    await exerciseFullServiceLifecycle(createDurableFileStore(dataDir), { name: "parcel", parcel: true });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("combined digital signed operating authority preserves full service lifecycle and rejects parcel/core substitution", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "kt-ra-marketplace-"));
  try {
    await exerciseFullServiceLifecycle(createDurableFileStore(dataDir), { name: "marketplace", marketplace: true });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable Railway OAuth persists a restricted rotated token and serializes concurrent refresh", async () => {
  const { resolveRailwayOAuthToken, describeRailwayOAuthConfiguration } = await import("../../services/release-authority/src/railway-oauth.mjs");
  const db = new PGlite();
  try {
    const store = createPostgresStore({ pool: db });
    await store.init();
    const env = {
      RAILWAY_OAUTH_CLIENT_ID: "fixture-client",
      RAILWAY_OAUTH_CLIENT_SECRET: "fixture-secret",
      RAILWAY_OAUTH_BOOTSTRAP_VERSION: "1",
      RAILWAY_OAUTH_REFRESH_TOKEN: "fixture-initial-refresh",
      RELEASE_AUTHORITY_PROVIDER_CREDENTIAL_KEY: "a".repeat(64),
    };
    let time = new Date("2026-12-01T00:00:00Z");
    let calls = 0;
    let release;
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const hold = new Promise((resolve) => { release = resolve; });
    const fetchImpl = async (url, options) => {
      assert.equal(url, "https://backboard.railway.com/oauth/token");
      assert.equal(options.redirect, "error");
      const index = ++calls;
      assert.equal(options.body.get("refresh_token"), index === 1 ? "fixture-initial-refresh" : "fixture-rotated-1");
      if (index === 1) { entered(); await hold; }
      return new Response(JSON.stringify({
        token_type: "Bearer",
        scope: "openid email profile offline_access workspace:viewer",
        expires_in: 3600,
        access_token: `fixture-access-${index}`,
        refresh_token: `fixture-rotated-${index}`,
      }));
    };
    const args = { env, store, fetchImpl, now: () => time };
    assert.equal(await describeRailwayOAuthConfiguration(args), "BOOTSTRAP_CONFIGURED");
    const first = resolveRailwayOAuthToken(args);
    await started;
    await assert.rejects(resolveRailwayOAuthToken(args), /in progress/);
    release();
    assert.equal(await first, "fixture-access-1");
    assert.equal(await describeRailwayOAuthConfiguration(args), "DURABLE_CREDENTIAL_STORED");
    const row = await store.getProviderCredential("railway-workspace-viewer");
    assert.equal(row.revision, 2);
    assert.ok(!row.sealed.includes("fixture-"));
    assert.equal(await resolveRailwayOAuthToken({ ...args, env: { ...env, RAILWAY_OAUTH_REFRESH_TOKEN: "" } }), "fixture-access-1");
    time = new Date(time.getTime() + 3500_000);
    assert.equal(await resolveRailwayOAuthToken(args), "fixture-access-2");
    assert.equal(calls, 2);
  } finally { await db.close(); }
});

test("Railway OAuth fails closed on uncertain rotation, excess scope and stale generation", async () => {
  const { resolveRailwayOAuthToken } = await import("../../services/release-authority/src/railway-oauth.mjs");
  const db = new PGlite();
  try {
    const store = createPostgresStore({ pool: db });
    await store.init();
    const env = {
      RAILWAY_OAUTH_CLIENT_ID: "fixture-client",
      RAILWAY_OAUTH_CLIENT_SECRET: "fixture-secret",
      RAILWAY_OAUTH_BOOTSTRAP_VERSION: "1",
      RAILWAY_OAUTH_REFRESH_TOKEN: "fixture-refresh",
      RELEASE_AUTHORITY_PROVIDER_CREDENTIAL_KEY: "b".repeat(64),
      RAILWAY_OAUTH_ACCESS_TOKEN: "must-not-fallback",
    };
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({
        token_type: "Bearer",
        scope: "openid email profile offline_access workspace:viewer workspace:admin",
        expires_in: 3600,
        access_token: "excess-scope-access",
        refresh_token: "excess-scope-refresh",
      }));
    };
    await assert.rejects(resolveRailwayOAuthToken({ env, store, fetchImpl }), /did not complete safely/);
    await assert.rejects(resolveRailwayOAuthToken({ env, store, fetchImpl }), /uncertain outcome/);
    assert.equal(calls, 1);
    const renewed = { ...env, RAILWAY_OAUTH_BOOTSTRAP_VERSION: "2", RAILWAY_OAUTH_REFRESH_TOKEN: "replacement-refresh" };
    assert.equal(await resolveRailwayOAuthToken({ env: renewed, store, fetchImpl: async () => new Response(JSON.stringify({
      token_type: "Bearer", scope: "openid email profile offline_access workspace:viewer", expires_in: 3600,
      access_token: "new-access", refresh_token: "new-refresh",
    })) }), "new-access");
    await assert.rejects(resolveRailwayOAuthToken({ env, store, fetchImpl }), /enrollment has changed/);
    assert.equal(calls, 1);
  } finally { await db.close(); }
});

test("operator-only Railway OAuth enrollment binds consent to one-time state and PKCE", async () => {
  const db = new PGlite();
  const env = {
    RAILWAY_OAUTH_CLIENT_ID: "fixture-client", RAILWAY_OAUTH_CLIENT_SECRET: "fixture-secret",
    RAILWAY_OAUTH_BOOTSTRAP_VERSION: "1", RELEASE_AUTHORITY_PROVIDER_CREDENTIAL_KEY: "c".repeat(64),
    RAILWAY_OAUTH_REDIRECT_URI: "https://authority.example/v1/release-authority/oauth/railway/callback",
  };
  const store = createPostgresStore({ pool: db });
  await store.init();
  let calls = 0;
  let challenge;
  const readToken = "fixture-read-token-12345";
  const adminToken = "fixture-admin-token-12345";
  const server = createServer(createReleaseAuthorityHandler({
    env, store, readToken, adminToken,
    fetchImpl: async (url, options) => {
      calls++;
      assert.equal(url, "https://backboard.railway.com/oauth/token");
      assert.equal(options.body.get("grant_type"), "authorization_code");
      assert.equal(options.body.get("code"), "fixture-code");
      assert.equal(options.body.get("redirect_uri"), env.RAILWAY_OAUTH_REDIRECT_URI);
      assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), challenge);
      return new Response(JSON.stringify({
        token_type: "Bearer", scope: "openid email profile offline_access workspace:viewer", expires_in: 3600,
        access_token: "private-access-fixture", refresh_token: "private-refresh-fixture",
      }));
    },
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/release-authority`;
  try {
    const denied = await fetch(`${origin}/admin/railway-oauth/enroll`, {
      method: "POST", headers: { authorization: `Bearer ${readToken}` },
    });
    assert.equal(denied.status, 403);
    const start = await fetch(`${origin}/admin/railway-oauth/enroll`, {
      method: "POST", headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(start.status, 201);
    const auth = new URL((await start.json()).authorizationUrl);
    assert.equal(auth.origin, "https://backboard.railway.com");
    assert.equal(auth.searchParams.get("scope"), "openid email profile offline_access workspace:viewer");
    assert.equal(auth.searchParams.get("prompt"), "consent");
    challenge = auth.searchParams.get("code_challenge");
    const callback = (state) => fetch(`${origin}/oauth/railway/callback?code=fixture-code&state=${encodeURIComponent(state)}`);
    assert.equal((await callback("wrong")).status, 400);
    assert.equal(calls, 0);
    const success = await callback(auth.searchParams.get("state"));
    assert.equal(success.status, 200);
    assert.deepEqual(await success.json(), { enrolled: true, authorizesCommercialLaunch: false });
    assert.equal((await callback(auth.searchParams.get("state"))).status, 400);
    assert.equal(calls, 1);
    const config = await fetch(`${origin}/provider-configuration`, { headers: { authorization: `Bearer ${readToken}` } });
    assert.equal((await config.json()).railway, "DURABLE_CREDENTIAL_STORED");
    const stored = await store.getProviderCredential("railway-workspace-viewer");
    assert.ok(!stored.sealed.includes("private-"));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});

test("Vercel private integration authenticates only the pinned project with renewable read-only tokens", async () => {
  const { resolveVercelIntegrationToken, describeVercelIntegrationConfiguration, exchangeVercelInstallationCode } =
    await import("../../services/release-authority/src/vercel-integration.mjs");
  const env = {
    VERCEL_TOKEN: "must-not-use-legacy",
    VERCEL_TEAM_ID: "team_0IBgTAc3EsQ6Pgloay5fuKHN",
    VERCEL_PROJECT_ID: "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2",
    VERCEL_INTEGRATION_CLIENT_ID: "oac_fixture",
    VERCEL_INTEGRATION_CLIENT_SECRET: "fixture-client-secret",
    VERCEL_INTEGRATION_INSTALLATION_ID: "icfg_fixture",
    VERCEL_INTEGRATION_REDIRECT_URI: "https://authority.example/v1/release-authority/oauth/vercel/callback",
  };
  const scopes = ["read:deployment", "read:domain", "read:integration-configuration", "read:project"];
  const config = {
    id: env.VERCEL_INTEGRATION_INSTALLATION_ID, integrationId: env.VERCEL_INTEGRATION_CLIENT_ID,
    ownerId: env.VERCEL_TEAM_ID, teamId: env.VERCEL_TEAM_ID, projectSelection: "selected",
    projects: [env.VERCEL_PROJECT_ID], scopes,
  };
  let issued = 0, checked = 0, instant = 0;
  let grant = config, tokenScope = scopes.join(" "), tokenTeam = env.VERCEL_TEAM_ID;
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url === "https://api.vercel.com/v2/oauth/access_token") {
      issued++;
      if (options.body.get("grant_type") === "authorization_code") {
        assert.equal(options.body.get("client_id"), env.VERCEL_INTEGRATION_CLIENT_ID);
        assert.equal(options.body.get("client_secret"), env.VERCEL_INTEGRATION_CLIENT_SECRET);
        assert.equal(options.body.get("code"), "fixture-code");
        assert.equal(options.body.get("redirect_uri"), env.VERCEL_INTEGRATION_REDIRECT_URI);
        assert.equal(options.headers.authorization, undefined);
      } else {
        assert.equal(options.body.get("grant_type"), "client_credentials");
        assert.equal(options.body.get("installation_id"), env.VERCEL_INTEGRATION_INSTALLATION_ID);
        assert.equal(options.body.has("scope"), false);
        assert.equal(options.headers.authorization, `Basic ${Buffer.from("oac_fixture:fixture-client-secret").toString("base64")}`);
      }
      return Response.json({ access_token: `private-fixture-${issued}`, token_type: "Bearer", expires_in: 3600,
        installation_id: config.id, team_id: tokenTeam, scope: tokenScope });
    }
    assert.equal(url, `https://api.vercel.com/v1/integrations/configuration/${config.id}?teamId=${config.teamId}`);
    assert.match(options.headers.authorization, /^Bearer private-fixture-\d+$/);
    checked++;
    return Response.json(grant);
  };
  const options = { env, fetchImpl, now: () => new Date(instant) };
  assert.equal(describeVercelIntegrationConfiguration(env), "CONFIGURED_UNVERIFIED");
  assert.equal(await resolveVercelIntegrationToken(options), "private-fixture-1");
  assert.equal(await resolveVercelIntegrationToken(options), "private-fixture-1");
  assert.equal(issued, 1);
  assert.equal(checked, 2);
  instant = 3_550_000;
  assert.equal(await resolveVercelIntegrationToken(options), "private-fixture-2");
  // Project scope is checked even when an unexpired access token is cached.
  for (const badGrant of [
    { ...config, projectSelection: "all" }, { ...config, projects: [env.VERCEL_PROJECT_ID, "prj_other"] },
    { ...config, status: "error" }, { ...config, disabledAt: 123 },
    { ...config, scopes: [...scopes, "write:project"] }, { ...config, ownerId: "team_other" },
  ]) {
    grant = badGrant;
    await assert.rejects(resolveVercelIntegrationToken(options), /restricted to the single KT Couriers project/);
  }
  grant = config;
  tokenScope += " write:deployment";
  await assert.rejects(resolveVercelIntegrationToken(options), /read-only scopes/);
  tokenScope = scopes.join(" ");
  tokenTeam = "team_wrong";
  await assert.rejects(resolveVercelIntegrationToken(options), /read-only scopes/);
  tokenTeam = env.VERCEL_TEAM_ID;
  const partial = { ...env, VERCEL_INTEGRATION_INSTALLATION_ID: "" };
  assert.equal(describeVercelIntegrationConfiguration(partial), "AUTHENTICATION_REQUIRED");
  await assert.rejects(resolveVercelIntegrationToken({ ...options, env: partial }), /pinned KT Couriers installation/);
  const enrolled = await exchangeVercelInstallationCode({ env: partial, code: "fixture-code", fetchImpl });
  assert.deepEqual(enrolled, { installationId: config.id, teamId: config.teamId, projectId: env.VERCEL_PROJECT_ID, verified: true });
  assert.doesNotMatch(JSON.stringify(enrolled), /private-fixture|client-secret/);
});

test("Vercel callback does not enroll without a separately authenticated operator", async () => {
  const db = new PGlite();
  const store = createPostgresStore({ pool: db });
  await store.init();
  let calls = 0;
  const server = createServer(createReleaseAuthorityHandler({
    store, env: {}, readToken: "fixture-read-token-12345", adminToken: "fixture-admin-token-12345",
    fetchImpl: async () => { calls++; throw new Error("Unexpected provider request"); },
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/release-authority`;
  try {
    const callback = await fetch(`${origin}/oauth/vercel/callback?code=not-to-reflect&next=https://example.com`);
    assert.equal(callback.status, 200);
    assert.doesNotMatch(await callback.text(), /not-to-reflect|example.com/);
    const denied = await fetch(`${origin}/admin/vercel-integration/enroll`, {
      method: "POST", headers: { authorization: "Bearer fixture-read-token-12345" },
    });
    assert.equal(denied.status, 403);
    assert.equal(calls, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
