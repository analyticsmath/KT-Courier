import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireAdminApiPermission: vi.fn(),
  mutation: vi.fn(),
  txExecuteRaw: vi.fn(),
  systemSettingFindUnique: vi.fn(),
  systemSettingFindMany: vi.fn(),
  systemSettingUpsert: vi.fn(),
  systemSettingUpdate: vi.fn(),
  adminActivityLogCreate: vi.fn(),
  transactionMock: vi.fn(),
}));

vi.mock("@/lib/auth/admin-api", () => ({
  requireAdminApiPermission: mocks.requireAdminApiPermission,
}));

vi.mock("@/lib/client-platform/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/client-platform/api")>("@/lib/client-platform/api");
  return {
    ...actual,
    mutation: mocks.mutation,
  };
});

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    $transaction: mocks.transactionMock,
    systemSetting: {
      findUnique: mocks.systemSettingFindUnique,
      findMany: mocks.systemSettingFindMany,
      upsert: mocks.systemSettingUpsert,
      update: mocks.systemSettingUpdate,
    },
    adminActivityLog: {
      create: mocks.adminActivityLogCreate,
    },
  },
}));

import { POST, PATCH } from "@/app/api/admin/production-readiness/route";
import {
  evidenceIsCurrent,
  recordAcceptanceEvidence,
  reviewAcceptanceEvidence,
} from "@/lib/production-readiness/evidence";
import { applyReleaseAndParityGuardsToEntries } from "@/lib/production-readiness/readiness-guards";
import {
  assertSafeRemoteUrl,
  buildProductionVerificationOptions,
  verifyProductionParityRemote,
} from "@/lib/production-readiness/verification-adapters.server";
import {
  AUDIT_RECEIPT_SCHEMA_VERSION,
  REQUIRED_PROTECTED_AUDIT_TABLES,
  computeAuditReceiptDigest,
  computeProtectedSnapshotDigest,
  evaluateAuditComparison,
  hashAuditHost,
} from "@/services/release-authority/src/audit-receipt.mjs";
import type { Capability } from "@/lib/production-readiness/contracts";

function buildValidTestAuditReceipt(options: {
  releaseSha: string;
  receiptReference: string;
  vercelDeploymentId: string;
  webDeploymentId: string;
  operationsDeploymentId: string;
  queryDeploymentId: string;
  observedAt: string;
  expiresAt: string;
}) {
  const snapshotMap = Object.fromEntries(
    REQUIRED_PROTECTED_AUDIT_TABLES.map((t, idx) => [
      t,
      { count: idx + 1, hash: idx.toString(16).padStart(64, "0") },
    ]),
  );
  const digest = computeProtectedSnapshotDigest(snapshotMap);
  const comparison = evaluateAuditComparison(snapshotMap, snapshotMap);
  const body = {
    schemaVersion: AUDIT_RECEIPT_SCHEMA_VERSION,
    receiptReference: options.receiptReference,
    releaseSha: options.releaseSha,
    baselineReference: `${options.receiptReference}-base`,
    baselineSha: options.releaseSha,
    baselineAt: options.observedAt,
    observedAt: options.observedAt,
    expiresAt: options.expiresAt,
    window: {
      captureMode: "BEFORE_AND_AFTER_COMPARISON",
      windowStart: options.observedAt,
      windowEnd: options.observedAt,
    },
    deployments: {
      vercelDeploymentId: options.vercelDeploymentId,
      webDeploymentId: options.webDeploymentId,
      operationsDeploymentId: options.operationsDeploymentId,
      queryDeploymentId: options.queryDeploymentId,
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
      baselineDigest: digest,
      candidateDigest: digest,
      baselineProtected: snapshotMap,
      candidateProtected: snapshotMap,
    },
    comparison,
    provenance: {
      auditorPrincipal: "ops-auditor-01",
      reviewerPrincipal: null,
      captureSource: "DEDICATED_READONLY_CLI",
    },
  };
  return { ...body, receiptDigest: computeAuditReceiptDigest(body) };
}

describe("production readiness API, verification adapters, and parity guards", () => {
  const releaseSha = "691ebded959858e86b4cb28674f52394c1f5676c";
  const vercelTeamId = "team_kt_courier_test";
  const vercelProjectId = "prj_kt_courier_test";
  const observedAt = "2026-10-07T00:05:00.000Z";
  const expiresAt = "2026-10-07T02:00:00.000Z";
  const reviewNow = new Date("2026-10-07T00:10:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdminApiPermission.mockResolvedValue({
      user: { id: "admin-1", role: "SUPER_ADMIN" },
      response: null,
    });
  });

  it("blocks SSRF private/loopback URLs and verifies full 4-service Vercel + Railway + ready + audit parity", async () => {
    await expect(assertSafeRemoteUrl("http://verifier.example.com/parity")).rejects.toMatchObject({
      code: "UNSAFE_VERIFIER_URL",
      status: 409,
    });
    await expect(
      assertSafeRemoteUrl("https://127.0.0.1/parity"),
    ).rejects.toMatchObject({ code: "UNSAFE_VERIFIER_URL", status: 409 });
    await expect(
      assertSafeRemoteUrl("https://evil.example.com/parity", {
        resolveDns: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_VERIFIER_URL", status: 409 });

    const parityInput = {
      releaseSha,
      vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
      webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
      operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
      queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
      protectedDataAuditReference: "audit-ref-01",
    };

    const badServiceFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("api.vercel.com")) {
        return new Response(JSON.stringify({ id: parityInput.vercelDeploymentId, projectId: vercelProjectId, ownerId: vercelTeamId, readyState: "READY", meta: { githubCommitSha: releaseSha } }), { status: 200 });
      }
      if (target.includes("backboard.railway.com")) {
        return new Response(
          JSON.stringify({
            data: {
              web: { id: parityInput.webDeploymentId, status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "web" } },
              operations: { id: parityInput.operationsDeploymentId, status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "operations" } },
              query: { id: parityInput.queryDeploymentId, status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "wrong-service" } },
              releaseAuthority: { id: "d931ef12-ad8c-4188-aa79-a087ce91260d", status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "release-authority" } },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ status: "ready", database: "reachable", redis: "connected" }), { status: 200 });
    }) as unknown as typeof fetch;

    const validReceipt = buildValidTestAuditReceipt({
      releaseSha,
      receiptReference: "audit-ref-01",
      vercelDeploymentId: parityInput.vercelDeploymentId,
      webDeploymentId: parityInput.webDeploymentId,
      operationsDeploymentId: parityInput.operationsDeploymentId,
      queryDeploymentId: parityInput.queryDeploymentId,
      observedAt,
      expiresAt,
    });

    // Fail closed when KT_PARITY_VERIFIER_URL and auditReceiptResolver are both omitted
    await expect(
      verifyProductionParityRemote(parityInput, {
        env: {
          VERCEL_TOKEN: "vercel_tok",
          VERCEL_TEAM_ID: vercelTeamId,
          VERCEL_PROJECT_ID: vercelProjectId,
          RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
          RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
          PAYMENT_APP_ORIGIN: "https://127.0.0.1",
        },
        allowLoopbackForTest: true,
        now: reviewNow,
      }),
    ).rejects.toMatchObject({ code: "PARITY_VERIFICATION_UNAVAILABLE", status: 409 });

    await expect(
      verifyProductionParityRemote(parityInput, {
        env: {
          VERCEL_TOKEN: "vercel_tok",
          VERCEL_TEAM_ID: vercelTeamId,
          VERCEL_PROJECT_ID: vercelProjectId,
          RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
          RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
          PAYMENT_APP_ORIGIN: "https://127.0.0.1",
        },
        allowLoopbackForTest: true,
        now: reviewNow,
        fetchImpl: badServiceFetch,
        auditReceiptResolver: async () => validReceipt,
      }),
    ).rejects.toMatchObject({ code: "PARITY_VERIFICATION_MISMATCH", status: 409 });

    const goodFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("api.vercel.com")) {
        return new Response(JSON.stringify({ id: parityInput.vercelDeploymentId, projectId: vercelProjectId, ownerId: vercelTeamId, readyState: "READY", meta: { githubCommitSha: releaseSha } }), { status: 200 });
      }
      if (target.includes("backboard.railway.com")) {
        return new Response(
          JSON.stringify({
            data: {
              web: { id: parityInput.webDeploymentId, status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "web" } },
              operations: { id: parityInput.operationsDeploymentId, status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "operations" } },
              query: { id: parityInput.queryDeploymentId, status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "query-storefront-categories" } },
              releaseAuthority: { id: "d931ef12-ad8c-4188-aa79-a087ce91260d", status: "SUCCESS", meta: { commitHash: releaseSha }, service: { name: "release-authority" } },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ status: "ready", database: "reachable", redis: "connected" }), { status: 200 });
    }) as unknown as typeof fetch;

    const wrongVercelProjectFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("api.vercel.com")) {
        return new Response(JSON.stringify({
          id: parityInput.vercelDeploymentId,
          projectId: "prj_unrelated_project",
          ownerId: vercelTeamId,
          readyState: "READY",
          meta: { githubCommitSha: releaseSha },
        }), { status: 200 });
      }
      return goodFetch(url);
    }) as unknown as typeof fetch;

    await expect(
      verifyProductionParityRemote(parityInput, {
        env: {
          VERCEL_TOKEN: "vercel_tok",
          VERCEL_TEAM_ID: vercelTeamId,
          VERCEL_PROJECT_ID: vercelProjectId,
          RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
          RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
          PAYMENT_APP_ORIGIN: "https://127.0.0.1",
        },
        allowLoopbackForTest: true,
        now: reviewNow,
        fetchImpl: wrongVercelProjectFetch,
        auditReceiptResolver: async () => validReceipt,
      }),
    ).rejects.toMatchObject({ code: "PARITY_VERIFICATION_MISMATCH", status: 409 });

    const result = await verifyProductionParityRemote(parityInput, {
      env: {
        VERCEL_TOKEN: "vercel_tok",
        VERCEL_TEAM_ID: vercelTeamId,
        VERCEL_PROJECT_ID: vercelProjectId,
        RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
        RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
        PAYMENT_APP_ORIGIN: "https://127.0.0.1",
      },
      allowLoopbackForTest: true,
      now: reviewNow,
      fetchImpl: goodFetch,
      auditReceiptResolver: async () => validReceipt,
    });
    expect(result.querySha).toBe(releaseSha);
    expect(result.queryStatus).toBe("SUCCESS");
    expect(result.releaseAuthorityDeploymentId).toBe("d931ef12-ad8c-4188-aa79-a087ce91260d");
    expect(result.releaseAuthoritySha).toBe(releaseSha);
    expect(result.releaseAuthorityStatus).toBe("SUCCESS");
    expect(result.leastPrivilege).toBe(true);
    expect(result.auditBaselinePresent).toBe(true);
    expect(result.auditInventoryComplete).toBe(true);
    expect(result.auditParityEligible).toBe(true);
    expect(result.auditDigest).toBe(validReceipt.receiptDigest);

    const wrongReleaseAuthorityShaFetch = vi.fn(async (url: string | URL | Request) => {
      const response = await goodFetch(url);
      if (!String(url).includes("backboard.railway.com")) return response;
      const payload = await response.json() as { data: { releaseAuthority: { meta: { commitHash: string } } } };
      payload.data.releaseAuthority.meta.commitHash = "b".repeat(40);
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(
      verifyProductionParityRemote(parityInput, {
        env: {
          VERCEL_TOKEN: "vercel_tok",
          VERCEL_TEAM_ID: vercelTeamId,
          VERCEL_PROJECT_ID: vercelProjectId,
          RAILWAY_OAUTH_ACCESS_TOKEN: "rail_tok",
          RAILWAY_DEPLOYMENT_ID: "d931ef12-ad8c-4188-aa79-a087ce91260d",
          PAYMENT_APP_ORIGIN: "https://127.0.0.1",
        },
        allowLoopbackForTest: true,
        now: reviewNow,
        fetchImpl: wrongReleaseAuthorityShaFetch,
        auditReceiptResolver: async () => validReceipt,
      }),
    ).rejects.toMatchObject({ code: "PARITY_VERIFICATION_MISMATCH", status: 409 });

    // App client still rejects incomplete/unprivileged external verifier responses even on HTTP 200
    await expect(
      verifyProductionParityRemote(parityInput, {
        env: { KT_PARITY_VERIFIER_URL: "https://127.0.0.1:8080/v1/release-authority/parity/verify" },
        allowLoopbackForTest: true,
        now: reviewNow,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              vercelSha: releaseSha,
              vercelState: "READY",
              webSha: releaseSha,
              webStatus: "SUCCESS",
              operationsSha: releaseSha,
              operationsStatus: "SUCCESS",
              querySha: releaseSha,
              queryStatus: "SUCCESS",
              releaseAuthorityDeploymentId: "d931ef12-ad8c-4188-aa79-a087ce91260d",
              releaseAuthoritySha: releaseSha,
              releaseAuthorityStatus: "SUCCESS",
              auditReleaseSha: releaseSha,
              auditReference: "audit-ref-01",
              auditDatabase: "kt_prod",
              auditClassification: "production",
              auditBaselinePresent: true,
              auditInventoryComplete: true,
              auditParityEligible: true,
              protectedDataUnchanged: true,
              leastPrivilege: false,
              auditObservedAt: observedAt,
              auditExpiresAt: expiresAt,
              auditDigest: validReceipt.receiptDigest,
            }),
            { status: 200 },
          )) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "AUDIT_LEAST_PRIVILEGE_REQUIRED", status: 409 });
  });

  it("runs remote verification before transaction lock and rejects stale expectedVersion on commit", async () => {
    const callOrder: string[] = [];
    const verifyParity = vi.fn(async () => {
      callOrder.push("remote-parity");
      return {
        vercelSha: releaseSha,
        vercelState: "READY",
        webSha: releaseSha,
        webStatus: "SUCCESS",
        operationsSha: releaseSha,
        operationsStatus: "SUCCESS",
        querySha: releaseSha,
        queryStatus: "SUCCESS",
        releaseAuthorityDeploymentId: "d931ef12-ad8c-4188-aa79-a087ce91260d",
        releaseAuthoritySha: releaseSha,
        releaseAuthorityStatus: "SUCCESS",
        auditReference: "audit-ref-01",
        auditReleaseSha: releaseSha,
        auditDatabase: "kt_prod",
        auditClassification: "production",
        auditBaselinePresent: true,
        auditInventoryComplete: true,
        auditParityEligible: true,
        protectedDataUnchanged: true,
        leastPrivilege: true,
        auditObservedAt: observedAt,
        auditExpiresAt: expiresAt,
        auditDigest: "b".repeat(64),
      };
    });

    // Outside tx: none stored; inside tx: concurrent writer bumped version to 1
    mocks.systemSettingFindUnique.mockResolvedValueOnce(null);
    mocks.transactionMock.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => {
      callOrder.push("begin-tx");
      return cb({
        $executeRaw: mocks.txExecuteRaw,
        systemSetting: {
          findUnique: vi.fn().mockResolvedValue({
            id: "set-1",
            updatedAt: new Date(observedAt),
            value: {
              evidence: {
                kind: "LIVE",
                key: "settlement_acceptance",
                releaseSha,
                observedAt,
                expiresAt,
                evidenceReference: "ref:12345678",
                reason: "Concurrent acceptance draft already stored",
                genuineOperatorAcceptance: true,
                financialAuthorizationReference: "FIN-0001",
              },
              version: 1,
              status: "DRAFT",
              authorId: "admin-other",
              approverId: null,
              approvedAt: null,
            },
          }),
          upsert: mocks.systemSettingUpsert,
        },
        adminActivityLog: { create: mocks.adminActivityLogCreate },
      });
    });

    const parityDraft = {
      expectedVersion: 0,
      evidence: {
        kind: "PARITY" as const,
        key: "production_deployment_sha_parity" as const,
        releaseSha,
        observedAt,
        expiresAt,
        evidenceReference: "audit:parity-tx-1",
        reason: "Verify zero external HTTP inside tx lock",
        vercelSha: releaseSha,
        webSha: releaseSha,
        operationsSha: releaseSha,
        querySha: releaseSha,
        vercelDeploymentId: "dpl_5Dq9XL1B5eSp3VneVKh2mBqyg9rR",
        webDeploymentId: "545fd6ec-13d6-4d33-9f31-073f1ea3440e",
        operationsDeploymentId: "98beae70-56e2-426f-87e2-955c56fda0e5",
        queryDeploymentId: "266e4ccf-ac8e-4bff-8362-a925597debe0",
        protectedDataAuditReference: "audit-ref-01",
        protectedDataUnchanged: true as const,
      },
    };

    await expect(
      recordAcceptanceEvidence("admin-1", parityDraft, {
        now: reviewNow,
        requireServerVerification: true,
        env: { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", RAILWAY_GIT_COMMIT_SHA: releaseSha },
        adapters: { verifyParity },
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_CONFLICT", status: 409 });

    expect(callOrder).toEqual(["remote-parity", "begin-tx"]);
    expect(verifyParity).toHaveBeenCalledTimes(1);

    // Self-review blocked cleanly before transaction
    mocks.systemSettingFindUnique.mockResolvedValueOnce({
      id: "set-2",
      updatedAt: new Date(observedAt),
      value: {
        evidence: parityDraft.evidence,
        version: 1,
        status: "DRAFT",
        authorId: "admin-1",
        approverId: null,
        approvedAt: null,
      },
    });
    await expect(
      reviewAcceptanceEvidence(
        "admin-1",
        { key: "production_deployment_sha_parity", expectedVersion: 1, action: "APPROVE", reason: "Trying self approval" },
        { now: reviewNow },
      ),
    ).rejects.toMatchObject({ code: "INDEPENDENT_REVIEW_REQUIRED", status: 403 });
    expect(mocks.transactionMock).toHaveBeenCalledTimes(1);
  });

  it("enforces POST/PATCH API validation and buildProductionVerificationOptions composition", async () => {
    const liveObservedAt = new Date(Date.now() - 60_000).toISOString();
    const liveExpiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    mocks.mutation.mockResolvedValueOnce({
      body: {
        expectedVersion: 0,
        evidence: {
          kind: "LIVE",
          key: "settlement_acceptance",
          releaseSha,
          observedAt: liveObservedAt,
          expiresAt: liveExpiresAt,
          evidenceReference: "finance:settlement-ok",
          reason: "Valid live settlement attestation draft",
          genuineOperatorAcceptance: true,
          financialAuthorizationReference: "FIN-AUTH-1234",
        },
      },
    });
    mocks.systemSettingFindUnique.mockResolvedValueOnce(null);
    mocks.transactionMock.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $executeRaw: mocks.txExecuteRaw,
        systemSetting: { findUnique: vi.fn().mockResolvedValue(null), upsert: mocks.systemSettingUpsert },
        adminActivityLog: { create: mocks.adminActivityLogCreate },
      }),
    );

    const req = new NextRequest("http://localhost/api/admin/production-readiness", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { verificationMode?: string; status: string };
    expect(body.verificationMode).toBe("HUMAN_ATTESTED");
    expect(body.status).toBe("DRAFT");

    mocks.mutation.mockResolvedValueOnce({ body: { bad: true } });
    const badPatch = await PATCH(new NextRequest("http://localhost/api/admin/production-readiness", { method: "PATCH" }));
    expect(badPatch.status).toBe(422);

    expect(buildProductionVerificationOptions({}).adapters?.verifyParity).toBeTypeOf("function");
  });

  it("downgrades READY live/sandbox acceptance without required provenance in production guards", async () => {
    mocks.systemSettingFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) => {
      if (where.key === "production_acceptance_vendor_onboarding_acceptance") {
        return {
          value: {
            evidence: {
              kind: "LIVE",
              key: "vendor_onboarding_acceptance",
              releaseSha,
              observedAt,
              expiresAt,
              evidenceReference: "vendor:onboard-01",
              reason: "Legacy draft missing verification mode",
              genuineOperatorAcceptance: true,
              financialAuthorizationReference: "FIN-AUTH-001",
            },
            version: 2,
            status: "APPROVED",
            authorId: "admin-1",
            approverId: "admin-2",
            approvedAt: observedAt,
          },
        };
      }
      return null;
    });

    const entries: Capability[] = [
      {
        key: "vendor_onboarding_acceptance",
        owner: "OPERATIONS",
        status: "READY",
        severity: "INFO",
        reasonCode: "OK",
        safeSummary: "Ready",
      },
    ];
    const guarded = await applyReleaseAndParityGuardsToEntries(entries, {
      now: reviewNow,
      env: { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", RAILWAY_GIT_COMMIT_SHA: releaseSha },
    });
    expect(guarded[0]?.status).toBe("BLOCKED_LIVE_ACCEPTANCE");
    expect(guarded[0]?.reasonCode).toBe("ACCEPTANCE_SERVER_VERIFICATION_REQUIRED");
  });

  it("rejects self-approval even for a Super Admin and lets a second reviewer repair previously stranded evidence", async () => {
    const observedAt = new Date(Date.now() - 60_000).toISOString();
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const reviewNow = new Date();

    const draft = {
      id: "set-ci",
      updatedAt: new Date(observedAt),
      value: {
        evidence: {
          kind: "CI",
          key: "current_ci_certification",
          releaseSha,
          observedAt,
          expiresAt,
          evidenceReference: "ci-run-47097025867",
          reason: "Verified exact-SHA CI certification run",
          runUrl: "https://github.com/analyticsmath/KT-Courier/actions/runs/47097025867",
          conclusion: "SUCCESS",
          skippedCriticalTests: 0,
          testsPassed: 28,
        },
        version: 1,
        status: "DRAFT",
        authorId: "owner-1",
        approverId: null,
        approvedAt: null,
      },
    };
    mocks.systemSettingFindUnique.mockResolvedValueOnce(draft);
    await expect(reviewAcceptanceEvidence(
      "owner-1",
      { key: "current_ci_certification", expectedVersion: 1, action: "APPROVE", reason: "Cannot approve my own evidence" },
      { now: reviewNow, actorRole: "SUPER_ADMIN" },
    )).rejects.toMatchObject({ code: "INDEPENDENT_REVIEW_REQUIRED", status: 403 });
    expect(mocks.transactionMock).not.toHaveBeenCalled();
    const stranded = {
      ...draft,
      value: { ...draft.value, status: "APPROVED", approverId: "owner-1", approvedAt: observedAt },
    };
    mocks.systemSettingFindUnique.mockResolvedValueOnce(stranded);
    mocks.transactionMock.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $executeRaw: mocks.txExecuteRaw,
        systemSetting: {
          findUnique: vi.fn().mockResolvedValue(stranded),
          update: vi.fn().mockResolvedValue({}),
        },
        adminActivityLog: { create: mocks.adminActivityLogCreate },
      }),
    );

    const ciApproved = await reviewAcceptanceEvidence(
      "reviewer-2",
      { key: "current_ci_certification", expectedVersion: 1, action: "APPROVE", reason: "Owner-authorized exact CI run approval" },
      {
        now: reviewNow,
        actorRole: "SUPER_ADMIN",
        adapters: {
          verifyCiRun: async () => ({
            runId: "47097025867",
            repository: "analyticsmath/KT-Courier",
            workflowPath: ".github/workflows/production-certification.yml",
            headSha: releaseSha,
            headBranch: "main",
            status: "completed",
            conclusion: "success",
            skippedJobs: 0,
            jobsPassed: 28,
            primaryCiVerified: true,
            artifactsVerified: true,
            artifactDownloadVerified: true,
            artifactDownloadStatus: "VERIFIED",
            missingJobs: [],
            missingArtifacts: [],
            completedAt: new Date(Date.parse(observedAt) - 10_000).toISOString(),
            verifiedTestsPassed: 28,
          }),
        },
      },
    );
    expect(ciApproved.status).toBe("APPROVED");
    expect(ciApproved.approverId).toBe("reviewer-2");
    expect(ciApproved.authorId).toBe("owner-1");
    expect(ciApproved.evidence).toEqual(draft.value.evidence);
    expect(evidenceIsCurrent(ciApproved, releaseSha, reviewNow, { requireServerVerifiedInProd: true })).toBe(true);

    // Sensitive financial disbursement evidence MUST still require an independent reviewer even for SUPER_ADMIN.
    mocks.systemSettingFindUnique.mockResolvedValueOnce({
      id: "set-payout",
      updatedAt: new Date(observedAt),
      value: {
        evidence: {
          kind: "LIVE",
          key: "payout_acceptance",
          releaseSha,
          observedAt,
          expiresAt,
          evidenceReference: "finance:payout-01",
          reason: "Live payout verification draft",
          genuineOperatorAcceptance: true,
          financialAuthorizationReference: "FIN-PAYOUT-001",
        },
        version: 1,
        status: "DRAFT",
        authorId: "owner-1",
        approverId: null,
        approvedAt: null,
      },
    });
    await expect(
      reviewAcceptanceEvidence(
        "owner-1",
        { key: "payout_acceptance", expectedVersion: 1, action: "APPROVE", reason: "Owner attempting financial disbursement self-approval" },
        { now: reviewNow, actorRole: "SUPER_ADMIN" },
      ),
    ).rejects.toMatchObject({ code: "INDEPENDENT_REVIEW_REQUIRED", status: 403 });
  });
});
