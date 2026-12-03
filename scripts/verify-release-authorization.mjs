import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const requiredChecksManifest = JSON.parse(
  readFileSync(new URL("../docs/production-closure/phase2-required-checks.json", import.meta.url), "utf8"),
);
const REQUIRED_CERTIFICATION_JOB_COUNT = requiredChecksManifest.workflows.certification.requiredJobs.length;
import { exactCertificationSourceMatches } from "./check-closure-engineering-gates.mjs";
import { canonicalBytes, verifyReleaseAttestation } from "./release-attestation.mjs";
import { validateTrustBundle } from "./release-authority-helpers.mjs";
import {
  createHttpReleaseAuthorityAdapter,
  isValidEvidenceReference,
  isValidSha,
  resolveConfiguredTrust,
  validateAuthorityOriginWithDns,
} from "./release-authority-client.mjs";

const REPO = "analyticsmath/KT-Courier";
const EXPECTED_EXCLUDED_CAPABILITIES = ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"];
const REQUIRED_LAUNCH_SCOPE = [
  "audit",
  "checkout",
  "cod",
  "commissions",
  "notifications",
  "retention",
  "store_operational_policy",
];
const REQUIRED_POLICIES = ["cod", "commission", "retention"];
const REQUIRED_EVIDENCE_KEYS = [
  "provider",
  "packing",
  "driver_store",
  "physical_pod",
  "tax_finance",
  "notification",
  "media",
  "database_audit",
];
const DIGEST_HEX = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableEqual(a, b) {
  return Buffer.compare(canonicalBytes(a), canonicalBytes(b)) === 0;
}

/** Static baseline classification helper preserved for explicit refusal classification. */
export function classifyReleaseAttempt({ releaseSha, workflowSha, sourceSha, evidenceReference }) {
  let reason = "INDEPENDENT_AUTHORITY_UNAVAILABLE";
  if (!exactCertificationSourceMatches(sourceSha, workflowSha) || !exactCertificationSourceMatches(sourceSha, releaseSha)) {
    reason = "SOURCE_MISMATCH";
  } else if (!isValidEvidenceReference(evidenceReference)) {
    reason = "INVALID_EVIDENCE_REFERENCE";
  }
  return {
    schemaVersion: 1,
    releaseAuthorized: false,
    status: "RELEASE_NOT_AUTHORIZED",
    reason,
    sourceSha: isValidSha(sourceSha) ? sourceSha : null,
    evidenceReferenceDigest:
      typeof evidenceReference === "string" && evidenceReference.length <= 200 ? sha256Hex(evidenceReference) : null,
  };
}

function writeArtifact(outputDir, filename, payload) {
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, filename), `${JSON.stringify(payload, null, 2)}\n`);
}

function refusalResult({ sourceSha, treeSha, evidenceReference, reason, detail, outputDir }) {
  const refusal = {
    schemaVersion: 2,
    releaseAuthorized: false,
    status: "RELEASE_NOT_AUTHORIZED",
    reason,
    detail,
    sourceSha: isValidSha(sourceSha) ? sourceSha : null,
    treeSha: isValidSha(treeSha) ? treeSha : null,
    evidenceReferenceDigest:
      typeof evidenceReference === "string" && evidenceReference.length <= 200 ? sha256Hex(evidenceReference) : null,
    evaluatedAt: new Date().toISOString(),
  };
  if (outputDir) {
    writeArtifact(outputDir, "release-authorization-refusal.json", refusal);
  }
  return refusal;
}

function verifyIndependentContext(context, { sourceSha, treeSha, evidenceReference, nowMs }) {
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    return { ok: false, reason: "AUTHORITY_UNREACHABLE", detail: "Verified release context missing." };
  }
  if (context.repository !== REPO || context.environment !== "production" || context.audience !== "kt-couriers-release") {
    return { ok: false, reason: "SCOPE_OR_POLICY_MISMATCH", detail: "Repository, environment, or audience mismatch in verified context." };
  }
  if (context.commitSha !== sourceSha || !isValidSha(context.treeSha) || context.treeSha !== treeSha) {
    return { ok: false, reason: "SOURCE_CONTEXT_MISMATCH", detail: "Commit SHA or tree SHA mismatch against verified release context." };
  }
  if (typeof context.evidenceReference !== "string" || context.evidenceReference !== evidenceReference) {
    return { ok: false, reason: "SOURCE_CONTEXT_MISMATCH", detail: "Evidence reference missing or mismatched in verified context." };
  }

  const ciRun = context.ciRun;
  if (
    !ciRun ||
    ciRun.workflowName !== "CI" ||
    (ciRun.workflowPath !== undefined && ciRun.workflowPath !== ".github/workflows/ci.yml") ||
    (ciRun.headBranch !== undefined && ciRun.headBranch !== "main") ||
    ciRun.headSha !== sourceSha ||
    ciRun.status !== "completed" ||
    ciRun.conclusion !== "success" ||
    ciRun.mandatoryJobsSucceeded !== true ||
    ciRun.skippedCriticalJobs !== 0 ||
    typeof ciRun.artifactDigest !== "string" ||
    !DIGEST_HEX.test(ciRun.artifactDigest)
  ) {
    return { ok: false, reason: "CI_VERIFICATION_FAILED", detail: "Exact-SHA primary CI workflow on main did not pass all mandatory gates." };
  }

  const certRun = context.certificationRun;
  if (
    !certRun ||
    !Number.isInteger(certRun.id) ||
    certRun.id <= 0 ||
    certRun.workflowName !== "Engineering Certification" ||
    (certRun.workflowPath !== undefined && certRun.workflowPath !== ".github/workflows/production-certification.yml") ||
    (certRun.headBranch !== undefined && certRun.headBranch !== "main") ||
    certRun.headSha !== sourceSha ||
    certRun.status !== "completed" ||
    certRun.conclusion !== "success" ||
    !Number.isInteger(certRun.jobsTotal) ||
    certRun.jobsTotal < REQUIRED_CERTIFICATION_JOB_COUNT ||
    certRun.jobsPassed !== certRun.jobsTotal ||
    certRun.skippedJobs !== 0 ||
    typeof certRun.evidenceDigest !== "string" ||
    !DIGEST_HEX.test(certRun.evidenceDigest)
  ) {
    return {
      ok: false,
      reason: "CERTIFICATION_VERIFICATION_FAILED",
      detail: `Exact-SHA ${REQUIRED_CERTIFICATION_JOB_COUNT}-job Engineering Certification run on main not verified.`,
    };
  }

  const deployments = context.deployments;
  const vercel = deployments?.vercel;
  const web = deployments?.railwayWeb;
  const ops = deployments?.railwayOperations;
  const query = deployments?.railwayQuery;
  const releaseAuthority = deployments?.railwayReleaseAuthority;
  if (
    !vercel?.id ||
    vercel.sha !== sourceSha ||
    vercel.state !== "READY" ||
    vercel.target !== "production" ||
    !web?.id ||
    web.sha !== sourceSha ||
    web.status !== "SUCCESS" ||
    (web.serviceName !== undefined && web.serviceName !== "web") ||
    !ops?.id ||
    ops.sha !== sourceSha ||
    ops.status !== "SUCCESS" ||
    (ops.serviceName !== undefined && ops.serviceName !== "operations") ||
    !query?.id ||
    query.sha !== sourceSha ||
    query.status !== "SUCCESS" ||
    (query.serviceName !== undefined && query.serviceName !== "query-storefront-categories") ||
    !releaseAuthority?.id ||
    releaseAuthority.sha !== sourceSha ||
    releaseAuthority.status !== "SUCCESS" ||
    (releaseAuthority.serviceName !== undefined && releaseAuthority.serviceName !== "release-authority")
  ) {
    return {
      ok: false,
      reason: "DEPLOYMENT_PARITY_MISMATCH",
      detail: "Production Vercel and Railway (web, operations, query-storefront-categories, release-authority) deployments must all match candidate SHA in ready state.",
    };
  }

  const health = context.health;
  if (!health || health.postgresOnline !== true || health.redisOnline !== true || health.healthy !== true) {
    return { ok: false, reason: "HEALTH_CHECK_FAILED", detail: "Production PostgreSQL/Redis runtime health check is not healthy." };
  }

  const excluded = Array.isArray(context.scope?.excludedCapabilities) ? [...context.scope.excludedCapabilities].sort() : [];
  const mandatory = Array.isArray(context.scope?.mandatoryChecks) ? context.scope.mandatoryChecks : [];
  const mandatorySet = new Set(mandatory);
  if (
    mandatory.length === 0 ||
    !REQUIRED_LAUNCH_SCOPE.every((reqKey) => mandatorySet.has(reqKey)) ||
    new Set(excluded).size !== excluded.length ||
    !excluded.every((item) => EXPECTED_EXCLUDED_CAPABILITIES.includes(item))
  ) {
    return { ok: false, reason: "SCOPE_OR_POLICY_MISMATCH", detail: "Scope must preserve canonical launch checks and only governed optional exclusions." };
  }

  if (
    !context.policies ||
    typeof context.policies !== "object" ||
    Array.isArray(context.policies) ||
    !REQUIRED_POLICIES.every((k) => typeof context.policies[k] === "string" && SAFE_ID.test(context.policies[k]))
  ) {
    return { ok: false, reason: "SCOPE_OR_POLICY_MISMATCH", detail: "Verified policy digests missing canonical cod/commission/retention entries." };
  }

  for (const key of REQUIRED_EVIDENCE_KEYS) {
    const entry = context.evidence?.[key];
    if (
      !entry ||
      typeof entry.reference !== "string" ||
      !SAFE_ID.test(entry.reference) ||
      typeof entry.digest !== "string" ||
      !DIGEST_HEX.test(entry.digest) ||
      entry.revoked === true
    ) {
      return { ok: false, reason: "SCOPE_OR_POLICY_MISMATCH", detail: `Missing, malformed, or revoked verified evidence digest for ${key}.` };
    }
    const obsMs = typeof entry.observedAt === "string" ? Date.parse(entry.observedAt) : NaN;
    const expMs = typeof entry.expiresAt === "string" ? Date.parse(entry.expiresAt) : NaN;
    if (!Number.isFinite(obsMs) || obsMs > nowMs || !Number.isFinite(expMs) || expMs <= nowMs) {
      return { ok: false, reason: "STALE_EVIDENCE", detail: `Missing, future, or expired evidence timestamp for ${key}.` };
    }
  }

  const audit = context.auditReceipt;
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) {
    return {
      ok: false,
      reason: "AUDIT_RECEIPT_MISSING",
      detail: "Verified release context is missing protected-row database audit proof.",
    };
  }
  if (
    audit.releaseSha !== sourceSha ||
    audit.leastPrivilege !== true ||
    audit.inventoryComplete !== true ||
    audit.baselinePresent !== true ||
    audit.eligibleForParity !== true ||
    audit.revoked === true ||
    typeof audit.reference !== "string" ||
    !SAFE_ID.test(audit.reference) ||
    typeof audit.digest !== "string" ||
    !DIGEST_HEX.test(audit.digest)
  ) {
    return {
      ok: false,
      reason: "DATABASE_AUDIT_INVALID",
      detail: "Protected-row database audit proof failed least-privilege, baseline, inventory, or parity verification.",
    };
  }
  if (audit.unchanged !== true) {
    if (
      audit.documentedChangesAuthorized !== true ||
      typeof audit.documentedChangeReference !== "string" ||
      !SAFE_ID.test(audit.documentedChangeReference)
    ) {
      return {
        ok: false,
        reason: "AUDIT_PROTECTED_CHANGES_UNVERIFIED",
        detail: "Protected tables changed without independent reviewer authorization.",
      };
    }
  }
  if (
    audit.reference !== context.evidence.database_audit.reference ||
    audit.digest !== context.evidence.database_audit.digest
  ) {
    return {
      ok: false,
      reason: "SOURCE_CONTEXT_MISMATCH",
      detail: "Context database_audit evidence reference or digest does not match verified audit receipt.",
    };
  }
  if (audit.deployments) {
    const dep = audit.deployments;
    if (
      dep.vercelDeploymentId !== vercel.id ||
      dep.webDeploymentId !== web.id ||
      dep.operationsDeploymentId !== ops.id ||
      dep.queryDeploymentId !== query.id ||
      dep.releaseAuthorityDeploymentId !== releaseAuthority.id
    ) {
      return {
        ok: false,
        reason: "DEPLOYMENT_PARITY_MISMATCH",
        detail: "Audit receipt deployments do not match verified production deployments.",
      };
    }
  }
  const auditObsMs = typeof audit.observedAt === "string" ? Date.parse(audit.observedAt) : NaN;
  const auditExpMs = typeof audit.expiresAt === "string" ? Date.parse(audit.expiresAt) : NaN;
  if (!Number.isFinite(auditObsMs) || auditObsMs > nowMs || !Number.isFinite(auditExpMs) || auditExpMs <= nowMs) {
    return {
      ok: false,
      reason: "STALE_EVIDENCE",
      detail: "Protected-row audit receipt timestamp is missing, future-dated, or expired.",
    };
  }

  return { ok: true };
}

export async function authorizeProductionRelease({
  releaseSha,
  workflowSha,
  sourceSha,
  treeSha,
  evidenceReference,
  env = process.env,
  now = new Date(),
  outputDir = null,
  authorityAdapter = null,
  allowLoopbackForTest = false,
  resolveDns = undefined,
  trackedDirty = false,
}) {
  const staticAttempt = classifyReleaseAttempt({ releaseSha, workflowSha, sourceSha, evidenceReference });
  if (staticAttempt.reason !== "INDEPENDENT_AUTHORITY_UNAVAILABLE") {
    return refusalResult({
      sourceSha,
      treeSha,
      evidenceReference,
      reason: staticAttempt.reason,
      detail: "Source commit parity or evidence reference validation failed.",
      outputDir,
    });
  }
  if (!isValidSha(treeSha)) {
    return refusalResult({
      sourceSha,
      treeSha,
      evidenceReference,
      reason: "SOURCE_MISMATCH",
      detail: "Valid git tree SHA is required.",
      outputDir,
    });
  }

  let adapter = authorityAdapter;
  const originConfig = env.RELEASE_AUTHORITY_ORIGIN;
  const allowedOriginConfig = env.RELEASE_AUTHORITY_ALLOWED_ORIGIN || originConfig;
  const tokenConfig = env.RELEASE_AUTHORITY_TOKEN;

  if (!adapter) {
    if (!originConfig && !tokenConfig && !env.RELEASE_AUTHORITY_TRUST_ANCHORS && !env.RELEASE_AUTHORITY_TRUST_SHA256) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "INDEPENDENT_AUTHORITY_UNAVAILABLE",
        detail: "Independent release authority credentials and trust configuration are unavailable.",
        outputDir,
      });
    }
    if (trackedDirty) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "DIRTY_WORKTREE",
        detail: "Refusing release authorization in a worktree with uncommitted tracked modifications.",
        outputDir,
      });
    }
    const endpointCheck = await validateAuthorityOriginWithDns(originConfig, allowedOriginConfig, {
      allowLoopbackForTest,
      resolveDns,
    });
    if (!endpointCheck.ok) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: endpointCheck.reason,
        detail: endpointCheck.detail,
        outputDir,
      });
    }
    if (!tokenConfig || String(tokenConfig).trim().length < 16) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "INDEPENDENT_AUTHORITY_UNAVAILABLE",
        detail: "Independent authority bearer credential is not configured.",
        outputDir,
      });
    }
    adapter = createHttpReleaseAuthorityAdapter({
      origin: endpointCheck.origin,
      bearerToken: tokenConfig,
      claimBearerToken: env.RELEASE_AUTHORITY_CLAIM_TOKEN,
    });
  }

  const trustConfig = resolveConfiguredTrust(env, canonicalBytes);
  if (!trustConfig.ok) {
    return refusalResult({
      sourceSha,
      treeSha,
      evidenceReference,
      reason: trustConfig.reason,
      detail: trustConfig.detail,
      outputDir,
    });
  }

  const nowMs = now.getTime();
  let trustMap = trustConfig.trust;
  try {
    if (!trustMap && trustConfig.fetchRemoteTrustWithPinnedSha256) {
      const remoteTrustRaw = await adapter.getTrustBundle();
      const validated = validateTrustBundle(remoteTrustRaw);
      if (!validated.ok || sha256Hex(canonicalBytes(remoteTrustRaw)) !== trustConfig.fetchRemoteTrustWithPinnedSha256) {
        return refusalResult({
          sourceSha,
          treeSha,
          evidenceReference,
          reason: "TRUST_ANCHOR_INTEGRITY_MISMATCH",
          detail: "Remote trust bundle failed validation or pinned digest check.",
          outputDir,
        });
      }
      trustMap = validated.trust;
    }

    const [verifiedContext, envelope] = await Promise.all([
      adapter.getVerifiedReleaseContext({ releaseSha: sourceSha, treeSha, evidenceReference }),
      adapter.getSignedEvidenceEnvelope({ releaseSha: sourceSha, evidenceReference }),
    ]);

    const contextCheck = verifyIndependentContext(verifiedContext, { sourceSha, treeSha, evidenceReference, nowMs });
    if (!contextCheck.ok) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: contextCheck.reason,
        detail: contextCheck.detail,
        outputDir,
      });
    }

    const issuanceId = envelope?.payload?.issuanceId;
    if (typeof issuanceId !== "string" || issuanceId.length < 16 || issuanceId.length > 200) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "ATTESTATION_INVALID",
        detail: "Envelope payload issuanceId is missing or malformed.",
        outputDir,
      });
    }

    const revocations = await adapter.getRevocationStatus({
      releaseSha: sourceSha,
      evidenceReference,
      issuanceId,
      auditReference: verifiedContext.auditReceipt.reference,
    });
    const allEvidenceReferences = [
      evidenceReference,
      ...REQUIRED_EVIDENCE_KEYS.map((key) => verifiedContext.evidence[key].reference),
    ];
    const revokedAudits = revocations.revokedAuditReceiptIds ?? [];
    if (
      revocations.revokedIssuanceIds.includes(issuanceId) ||
      allEvidenceReferences.some((ref) => revocations.revokedEvidenceReferences.includes(ref)) ||
      revokedAudits.includes(verifiedContext.auditReceipt.reference) ||
      revokedAudits.includes(verifiedContext.auditReceipt.digest) ||
      envelope.payload.revoked === true
    ) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "EVIDENCE_REVOKED",
        detail: "Attestation issuance, domain evidence, or protected audit receipt is revoked.",
        outputDir,
      });
    }

    const effectiveTrust = Object.fromEntries(
      Object.entries(trustMap).map(([keyId, entry]) => [
        keyId,
        revocations.revokedKeyIds.includes(keyId) ? { ...entry, revoked: true } : entry,
      ]),
    );

    const envDigestOverride =
      typeof env?.RELEASE_RUNTIME_CONFIG_DIGEST === "string" && env.RELEASE_RUNTIME_CONFIG_DIGEST.trim()
        ? env.RELEASE_RUNTIME_CONFIG_DIGEST.trim().toLowerCase()
        : null;
    if (envDigestOverride && !DIGEST_HEX.test(envDigestOverride)) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
        detail: "RELEASE_RUNTIME_CONFIG_DIGEST environment override is malformed.",
        outputDir,
      });
    }

    const signedDigest =
      typeof envelope?.payload?.runtimeConfigDigest === "string"
        ? envelope.payload.runtimeConfigDigest.trim().toLowerCase()
        : "";
    if (!DIGEST_HEX.test(signedDigest)) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "ATTESTATION_INVALID",
        detail: "Commercial release requires a v3 signed envelope binding runtimeConfigDigest and authorizationNotAfter.",
        outputDir,
      });
    }
    if (envDigestOverride && envDigestOverride !== signedDigest) {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
        detail: "Signed runtimeConfigDigest disagrees with verified target RELEASE_RUNTIME_CONFIG_DIGEST.",
        outputDir,
      });
    }

    const attestationContext = {
      requireV3: true,
      commitSha: verifiedContext.commitSha,
      treeSha: verifiedContext.treeSha,
      ciRunId: String(verifiedContext.certificationRun.id),
      ciEvidenceDigest: verifiedContext.certificationRun.evidenceDigest,
      ciStatus: "success",
      deployments: {
        vercel: verifiedContext.deployments.vercel.id,
        railwayWeb: verifiedContext.deployments.railwayWeb.id,
        railwayOperations: verifiedContext.deployments.railwayOperations.id,
        railwayQuery: verifiedContext.deployments.railwayQuery.id,
        railwayReleaseAuthority: verifiedContext.deployments.railwayReleaseAuthority.id,
      },
      policies: verifiedContext.policies,
      evidence: Object.fromEntries(
        REQUIRED_EVIDENCE_KEYS.map((key) => [
          key,
          { reference: verifiedContext.evidence[key].reference, digest: verifiedContext.evidence[key].digest },
        ]),
      ),
      requestedScope: verifiedContext.scope.mandatoryChecks,
      excludedCapabilities: verifiedContext.scope.excludedCapabilities,
      runtimeConfigDigest: envDigestOverride ?? signedDigest,
      now: nowMs,
    };

    try {
      verifyReleaseAttestation(envelope, effectiveTrust, attestationContext);
    } catch {
      return refusalResult({
        sourceSha,
        treeSha,
        evidenceReference,
        reason: "ATTESTATION_INVALID",
        detail: "Release attestation signature, principal separation, freshness, or bound context verification failed.",
        outputDir,
      });
    }

    const claimReceipt = await adapter.claimSingleUseIssuance({
      repository: REPO,
      environment: "production",
      audience: "kt-couriers-release",
      commitSha: sourceSha,
      treeSha,
      issuanceId,
      evidenceReference,
      evidenceReferenceDigest: sha256Hex(evidenceReference),
      ciRunId: verifiedContext.ciRun.id,
      certificationRunId: verifiedContext.certificationRun.id,
      ciEvidenceDigest: verifiedContext.certificationRun.evidenceDigest,
      deployments: attestationContext.deployments,
      scopeDigest: sha256Hex(canonicalBytes(verifiedContext.scope)),
      policyDigest: sha256Hex(canonicalBytes(verifiedContext.policies)),
      runtimeConfigDigest: signedDigest,
      authorizationExpiresAt: envelope.payload.authorizationNotAfter,
    });

    const redactedSigners = envelope.approvals.map((approval) => ({
      role: approval.role,
      keyIdDigest: sha256Hex(approval.keyId),
      signerDigest: sha256Hex(approval.principal),
    }));

    const successResult = {
      schemaVersion: 3,
      releaseAuthorized: true,
      status: "RELEASE_AUTHORIZED",
      reason: "AUTHORIZED",
      repository: REPO,
      environment: "production",
      audience: "kt-couriers-release",
      sourceSha,
      treeSha,
      issuanceId: claimReceipt.issuanceId,
      receiptId: claimReceipt.receiptId,
      evidenceReferenceDigest: sha256Hex(evidenceReference),
      ciRunId: verifiedContext.ciRun.id,
      certificationRunId: verifiedContext.certificationRun.id,
      ciEvidenceDigest: verifiedContext.certificationRun.evidenceDigest,
      deployments: attestationContext.deployments,
      runtimeConfigDigest: claimReceipt.runtimeConfigDigest ?? signedDigest,
      signers: redactedSigners,
      issuedAt: envelope.payload.issuedAt,
      expiresAt: envelope.payload.expiresAt,
      authorizationExpiresAt: claimReceipt.authorizationExpiresAt ?? envelope.payload.authorizationNotAfter,
      authorizedAt: claimReceipt.claimedAt,
    };

    if (outputDir) {
      writeArtifact(outputDir, "release-authorization-result.json", successResult);
    }
    return successResult;
  } catch (error) {
    const reason =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "AUTHORITY_UNREACHABLE";
    return refusalResult({
      sourceSha,
      treeSha,
      evidenceReference,
      reason,
      detail: error instanceof Error ? error.message : "Independent authority verification failed.",
      outputDir,
    });
  }
}

export async function runReleaseAuthorizationCli({ env = process.env, outputDir = "output/production-closure" } = {}) {
  let sourceSha = null;
  let treeSha = null;
  let trackedDirty = false;
  try {
    sourceSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
    treeSha = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8", timeout: 5000 }).trim();
    trackedDirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8", timeout: 5000 }).trim().length > 0;
  } catch {
    /* refusal below handles missing git state */
  }

  const result = await authorizeProductionRelease({
    sourceSha,
    treeSha,
    releaseSha: env.RELEASE_SHA,
    workflowSha: env.WORKFLOW_SHA,
    evidenceReference: env.EVIDENCE_REFERENCE,
    trackedDirty,
    env,
    outputDir,
  });

  if (!result.releaseAuthorized) {
    console.error(`${result.status}: ${result.reason}. ${result.detail}`);
    return { exitCode: 1, result };
  }

  console.log(`${result.status}: issuance=${result.issuanceId} receipt=${result.receiptId} sha=${result.sourceSha}`);
  return { exitCode: 0, result };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { exitCode } = await runReleaseAuthorizationCli();
  process.exitCode = exitCode;
}
