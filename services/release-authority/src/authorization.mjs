import { resolveLaunchProfile } from "./launch-profiles.mjs";
import {
  AUDIENCE,
  DIGEST_PATTERN,
  ENVIRONMENT,
  EVIDENCE_KEYS,
  MAX_OPERATING_AUTHORIZATION_MS,
  REPOSITORY,
  REQUIRED_DEPLOYMENTS,
  SAFE_ID_PATTERN,
  SHA_PATTERN,
  canonicalBytes,
  canonicalString,
  sha256Hex,
  verifySignedEnvelope,
} from "./security.mjs";

const DEFAULT_LEASE_MS = 120_000;
const RENEWAL_WARNING_MS = 14 * 24 * 60 * 60_000;

function collectRevocationFailures({ envRecord, payload, trust, revocations, storedAudit, auditRef, auditDigest }) {
  const evidenceRefs = [
    envRecord.evidenceReference,
    ...Object.values(payload.evidence ?? {}).map((e) => e?.reference).filter(Boolean),
  ];
  const signerKeys = (envRecord.envelope.approvals ?? []).map((a) => a?.keyId).filter(Boolean);
  return (
    envRecord.revoked === true ||
    payload.revoked === true ||
    revocations.revokedIssuanceIds.includes(payload.issuanceId) ||
    evidenceRefs.some((ref) => revocations.revokedEvidenceReferences.includes(ref)) ||
    signerKeys.some((keyId) => revocations.revokedKeyIds.includes(keyId) || trust[keyId]?.revoked === true) ||
    storedAudit?.revoked === true ||
    (auditRef && revocations.revokedAuditReceiptIds?.includes(auditRef)) ||
    (auditDigest && revocations.revokedAuditReceiptIds?.includes(auditDigest))
  );
}

export async function claimAuthorizedRelease({
  store,
  input,
  now = () => new Date(),
}) {
  const issuanceId = typeof input?.issuanceId === "string" ? input.issuanceId.trim() : "";
  const commitSha = typeof input?.commitSha === "string"
    ? input.commitSha.trim().toLowerCase()
    : typeof input?.releaseSha === "string"
      ? input.releaseSha.trim().toLowerCase()
      : "";
  const treeSha = typeof input?.treeSha === "string" ? input.treeSha.trim().toLowerCase() : "";

  if (!SAFE_ID_PATTERN.test(issuanceId) || issuanceId.length < 16) {
    throw Object.assign(new Error("Valid issuanceId is required."), { status: 400, code: "ATTESTATION_INVALID" });
  }
  if (!SHA_PATTERN.test(commitSha) || (treeSha && !SHA_PATTERN.test(treeSha))) {
    throw Object.assign(new Error("Valid 40-char commitSha and treeSha are required."), { status: 400, code: "INVALID_RELEASE_SHA" });
  }

  const envRecord = await store.getEvidenceEnvelopeByIssuanceId(issuanceId);
  if (!envRecord || !envRecord.envelope?.payload) {
    throw Object.assign(new Error("Signed evidence envelope not found for issuance."), {
      status: 404,
      code: "EVIDENCE_NOT_FOUND",
    });
  }
  const payload = envRecord.envelope.payload;
  if (payload.version !== 3) {
    throw Object.assign(new Error("Commercial release claims require signed payload v3."), {
      status: 400,
      code: "ATTESTATION_VERSION_UNSUPPORTED",
    });
  }
  if (payload.commitSha !== commitSha || (treeSha && payload.treeSha !== treeSha)) {
    throw Object.assign(new Error("Envelope commit/tree SHA mismatches claim request."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_SHA_MISMATCH",
    });
  }
  if (input?.evidenceReference && input.evidenceReference !== envRecord.evidenceReference) {
    throw Object.assign(new Error("Evidence reference mismatches persisted signed envelope."), {
      status: 409,
      code: "SOURCE_CONTEXT_MISMATCH",
    });
  }
  if (
    input?.evidenceReferenceDigest &&
    input.evidenceReferenceDigest !== sha256Hex(envRecord.evidenceReference)
  ) {
    throw Object.assign(new Error("evidenceReferenceDigest mismatches persisted envelope reference."), {
      status: 409,
      code: "SOURCE_CONTEXT_MISMATCH",
    });
  }

  const auditRef = payload.evidence?.database_audit?.reference ?? "";
  const auditDigest = payload.evidence?.database_audit?.digest ?? "";
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const claimedAt = nowDate.toISOString();

  const [trust, context, storedAudit, revocations] = await Promise.all([
    store.getTrustBundle(),
    store.getReleaseContext({
      releaseSha: payload.commitSha,
      treeSha: payload.treeSha,
      evidenceReference: envRecord.evidenceReference,
    }),
    auditRef && SAFE_ID_PATTERN.test(auditRef) ? store.getAuditReceipt(auditRef) : Promise.resolve(null),
    store.getRevocationStatus({
      releaseSha: payload.commitSha,
      evidenceReference: envRecord.evidenceReference,
      issuanceId,
      auditReference: auditRef,
    }),
  ]);

  if (collectRevocationFailures({ envRecord, payload, trust, revocations, storedAudit, auditRef, auditDigest })) {
    throw Object.assign(new Error("Issuance, envelope evidence, key, or audit receipt is revoked."), {
      status: 410,
      code: "ISSUANCE_REVOKED",
    });
  }

  // Enforce v3 signature and 15-minute envelope validity at server current time.
  verifySignedEnvelope(envRecord.envelope, trust, {
    enforceTimeWindow: true,
    nowMs,
    requireV3: true,
  });
  const launchProfile = resolveLaunchProfile(payload);
  const expectedLaunchProfile = input?.expectedLaunchProfile ?? "CORE_PLATFORM";
  if (expectedLaunchProfile !== launchProfile.launchProfile) {
    throw Object.assign(new Error("Claim launch profile disagrees with the signed scope."), {
      status: 409, code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
    });
  }

  if (!context || typeof context !== "object") {
    throw Object.assign(new Error("Verified release context missing on authority server."), {
      status: 409,
      code: "CONTEXT_NOT_FOUND",
    });
  }

  // Verify persisted release context matches signed envelope facts completely.
  if (
    context.commitSha !== payload.commitSha ||
    context.treeSha !== payload.treeSha ||
    String(context.certificationRun?.id ?? "") !== payload.ciRunId ||
    context.certificationRun?.evidenceDigest !== payload.ciEvidenceDigest ||
    context.deployments?.vercel?.id !== payload.deployments.vercel ||
    context.deployments?.railwayWeb?.id !== payload.deployments.railwayWeb ||
    context.deployments?.railwayOperations?.id !== payload.deployments.railwayOperations ||
    context.deployments?.railwayQuery?.id !== payload.deployments.railwayQuery ||
    context.deployments?.railwayReleaseAuthority?.id !== payload.deployments.railwayReleaseAuthority ||
    canonicalString(context.policies) !== canonicalString(payload.policies) ||
    canonicalString([...(context.scope?.mandatoryChecks ?? [])].sort()) !== canonicalString([...payload.scope].sort()) ||
    canonicalString([...(context.scope?.excludedCapabilities ?? [])].sort()) !== canonicalString([...payload.excludedCapabilities].sort())
  ) {
    throw Object.assign(new Error("Persisted release context disagrees with signed attestation."), {
      status: 409,
      code: "SOURCE_CONTEXT_MISMATCH",
    });
  }

  for (const key of EVIDENCE_KEYS) {
    const ctxEv = context.evidence?.[key];
    const sigEv = payload.evidence?.[key];
    const obsMs = Date.parse(String(ctxEv?.observedAt ?? ""));
    const expMs = Date.parse(String(ctxEv?.expiresAt ?? ""));
    if (
      !ctxEv ||
      !sigEv ||
      ctxEv.reference !== sigEv.reference ||
      ctxEv.digest !== sigEv.digest ||
      ctxEv.revoked === true ||
      !Number.isFinite(obsMs) ||
      obsMs > nowMs ||
      !Number.isFinite(expMs) ||
      expMs <= nowMs
    ) {
      throw Object.assign(new Error(`Verified context evidence '${key}' is missing, expired, or mismatched.`), {
        status: 409,
        code: "STALE_EVIDENCE",
      });
    }
  }

  const auditObsMs = Date.parse(String(storedAudit?.receipt?.observedAt ?? context.auditReceipt?.observedAt ?? ""));
  const auditExpMs = Date.parse(String(storedAudit?.receipt?.expiresAt ?? context.auditReceipt?.expiresAt ?? ""));
  if (
    !storedAudit ||
    storedAudit.revoked === true ||
    storedAudit.releaseSha !== payload.commitSha ||
    storedAudit.receiptDigest !== auditDigest ||
    storedAudit.receiptReference !== auditRef ||
    storedAudit.receipt?.databaseIdentity?.leastPrivilegeVerified !== true ||
    storedAudit.receipt?.comparison?.eligibleForParity !== true ||
    context.auditReceipt?.digest !== storedAudit.receiptDigest ||
    context.auditReceipt?.reference !== storedAudit.receiptReference ||
    !Number.isFinite(auditObsMs) ||
    auditObsMs > nowMs ||
    !Number.isFinite(auditExpMs) ||
    auditExpMs <= nowMs
  ) {
    throw Object.assign(new Error("Protected-row audit receipt missing, invalid, unverified, or stale."), {
      status: 409,
      code: "DATABASE_AUDIT_INVALID",
    });
  }

  const evidenceMinExpiryMs = Math.min(
    auditExpMs,
    ...EVIDENCE_KEYS.map((key) => Date.parse(String(context.evidence[key].expiresAt))),
  );
  const signedNotAfterMs = Date.parse(payload.authorizationNotAfter);
  if (signedNotAfterMs <= nowMs || signedNotAfterMs - Date.parse(payload.issuedAt) > MAX_OPERATING_AUTHORIZATION_MS) {
    throw Object.assign(new Error("Signed authorizationNotAfter operating window invalid or expired."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_EXPIRED",
    });
  }
  const effectiveOperatingExpiryMs = Math.min(signedNotAfterMs, evidenceMinExpiryMs);
  if (effectiveOperatingExpiryMs <= nowMs) {
    throw Object.assign(new Error("Operating authorization bounded by current evidence expiry has expired."), {
      status: 409,
      code: "STALE_EVIDENCE",
    });
  }
  const derivedAuthExpiresAt = new Date(effectiveOperatingExpiryMs).toISOString();
  const derivedRuntimeConfigDigest = payload.runtimeConfigDigest;
  const derivedScopeDigest = sha256Hex(canonicalBytes(context.scope));
  const derivedPolicyDigest = sha256Hex(canonicalBytes(payload.policies));

  // Any client-supplied confirmation values must not diverge from signed server facts.
  if (
    (typeof input?.runtimeConfigDigest === "string" && input.runtimeConfigDigest.trim().toLowerCase() !== derivedRuntimeConfigDigest) ||
    (typeof input?.authorizationExpiresAt === "string" && input.authorizationExpiresAt.trim() !== payload.authorizationNotAfter && input.authorizationExpiresAt.trim() !== derivedAuthExpiresAt) ||
    (input?.deployments && canonicalString(input.deployments) !== canonicalString(payload.deployments)) ||
    (typeof input?.scopeDigest === "string" && input.scopeDigest.trim().toLowerCase() !== derivedScopeDigest) ||
    (typeof input?.policyDigest === "string" && input.policyDigest.trim().toLowerCase() !== derivedPolicyDigest)
  ) {
    throw Object.assign(new Error("Claim request fields diverge from verified signed envelope or context."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
    });
  }

  const claimFingerprint = sha256Hex(
    canonicalBytes({
      version: 3,
      issuanceId,
      commitSha: payload.commitSha,
      treeSha: payload.treeSha,
      evidenceReference: envRecord.evidenceReference,
      runtimeConfigDigest: derivedRuntimeConfigDigest,
      authorizationNotAfter: payload.authorizationNotAfter,
      deployments: payload.deployments,
      scopeDigest: derivedScopeDigest,
      policyDigest: derivedPolicyDigest,
      auditReceiptDigest: storedAudit.receiptDigest,
    }),
  );

  return store.claimSingleUseIssuance({
    repository: REPOSITORY,
    environment: ENVIRONMENT,
    audience: AUDIENCE,
    issuanceId,
    commitSha: payload.commitSha,
    treeSha: payload.treeSha,
    evidenceReferenceDigest: sha256Hex(envRecord.evidenceReference),
    ciRunId: Number(context.ciRun?.id ?? payload.ciRunId),
    certificationRunId: Number(context.certificationRun?.id ?? payload.ciRunId),
    ciEvidenceDigest: payload.ciEvidenceDigest,
    deployments: payload.deployments,
    scopeDigest: derivedScopeDigest,
    policyDigest: derivedPolicyDigest,
    runtimeConfigDigest: derivedRuntimeConfigDigest,
    authorizationExpiresAt: derivedAuthExpiresAt,
    claimedAt,
    payloadVersion: 3,
    claimFingerprint,
    auditReceiptReference: storedAudit.receiptReference,
    auditReceiptDigest: storedAudit.receiptDigest,
  });
}

export async function verifyClaimedReleaseAuthorization({
  store,
  input,
  now = () => new Date(),
}) {
  const releaseSha = typeof input?.releaseSha === "string" ? input.releaseSha.trim().toLowerCase() : "";
  if (!SHA_PATTERN.test(releaseSha)) {
    throw Object.assign(new Error("Valid 40-char release SHA is required."), {
      status: 400,
      code: "INVALID_RELEASE_SHA",
    });
  }

  const issuanceIdFilter =
    typeof input?.issuanceId === "string" && input.issuanceId.trim() ? input.issuanceId.trim() : null;
  const receiptIdFilter =
    typeof input?.receiptId === "string" && input.receiptId.trim() ? input.receiptId.trim() : null;
  const requestedConfigDigest =
    typeof input?.runtimeConfigDigest === "string" && input.runtimeConfigDigest.trim()
      ? input.runtimeConfigDigest.trim().toLowerCase()
      : null;

  if (!requestedConfigDigest || !DIGEST_PATTERN.test(requestedConfigDigest)) {
    throw Object.assign(new Error("Valid 64-hex runtimeConfigDigest is required for release verification."), {
      status: 400,
      code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
    });
  }

  let claims = await store.findIssuanceClaims({
    ...(issuanceIdFilter ? { issuanceId: issuanceIdFilter } : { releaseSha }),
  });

  if (issuanceIdFilter && claims.length === 0) {
    throw Object.assign(new Error("No release authorization found for the requested issuance."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_NOT_FOUND",
    });
  }

  if (issuanceIdFilter && claims.length > 0 && claims[0].commitSha !== releaseSha) {
    throw Object.assign(new Error("Release authorization issuance belongs to a different commit SHA."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_SHA_MISMATCH",
    });
  }

  if (!issuanceIdFilter && claims.length === 0) {
    throw Object.assign(new Error("No active RELEASE_AUTHORIZED claim found for this release SHA."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_NOT_FOUND",
    });
  }

  if (receiptIdFilter) {
    const matchedByReceipt = claims.filter((c) => c.receiptId === receiptIdFilter);
    if (matchedByReceipt.length === 0) {
      throw Object.assign(new Error("Release authorization receipt ID does not match active issuance."), {
        status: 409,
        code: "RELEASE_AUTHORIZATION_REPLAYED",
      });
    }
    claims = matchedByReceipt;
  }

  claims.sort((a, b) => Date.parse(b.claimedAt) - Date.parse(a.claimedAt));
  const claim = claims[0];

  if ((claim.payloadVersion ?? 2) < 3) {
    throw Object.assign(new Error("Legacy v2 or unsigned release grants cannot authorize public commercial checkout."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_VERSION_UNSUPPORTED",
    });
  }

  if (claim.commitSha !== releaseSha) {
    throw Object.assign(new Error("Release authorization commit SHA mismatch."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_SHA_MISMATCH",
    });
  }

  const envRecord = await store.getEvidenceEnvelopeByIssuanceId(claim.issuanceId);
  if (!envRecord || !envRecord.envelope?.payload) {
    throw Object.assign(new Error("Claimed release authorization lacks a persisted signed envelope."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_REPLAYED",
    });
  }

  const payload = envRecord.envelope.payload;
  if (payload.version !== 3 || payload.commitSha !== releaseSha || payload.issuanceId !== claim.issuanceId) {
    throw Object.assign(new Error("Envelope version or metadata conflicts with claimed release authorization."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_SHA_MISMATCH",
    });
  }

  const auditRef = payload.evidence?.database_audit?.reference ?? claim.auditReceiptReference ?? null;
  const auditDigest = payload.evidence?.database_audit?.digest ?? claim.auditReceiptDigest ?? null;
  const [trust, revocations, storedAudit] = await Promise.all([
    store.getTrustBundle(),
    store.getRevocationStatus({
      releaseSha,
      evidenceReference: envRecord.evidenceReference,
      issuanceId: claim.issuanceId,
      auditReference: auditRef ?? undefined,
    }),
    auditRef && SAFE_ID_PATTERN.test(auditRef) ? store.getAuditReceipt(auditRef) : Promise.resolve(null),
  ]);

  if (collectRevocationFailures({ envRecord, payload, trust, revocations, storedAudit, auditRef, auditDigest })) {
    throw Object.assign(new Error("Release authorization, signing key, evidence, or audit receipt has been revoked."), {
      status: 410,
      code: "RELEASE_AUTHORIZATION_REVOKED",
    });
  }

  if (
    !storedAudit ||
    !auditDigest ||
    storedAudit.receiptDigest !== auditDigest ||
    storedAudit.releaseSha !== releaseSha ||
    storedAudit.receipt?.databaseIdentity?.leastPrivilegeVerified !== true
  ) {
    throw Object.assign(new Error("Release authorization lacks valid unrevoked protected-row audit receipt."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_AUDIT_INVALID",
    });
  }

  const claimedMs = Date.parse(claim.claimedAt);
  if (!Number.isFinite(claimedMs)) {
    throw Object.assign(new Error("Claimed authorization timestamp is invalid."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_EXPIRED",
    });
  }

  // Verify the short signing envelope was valid AT claim time (claimedMs),
  // allowing long-lived verification across authorizationNotAfter after envelope expiry!
  verifySignedEnvelope(envRecord.envelope, trust, {
    enforceTimeWindow: true,
    nowMs: claimedMs,
    requireV3: true,
  });
  const launchProfile = resolveLaunchProfile(payload);
  const expectedLaunchProfile = input?.expectedLaunchProfile ?? "CORE_PLATFORM";
  if (expectedLaunchProfile !== launchProfile.launchProfile) {
    throw Object.assign(new Error("Runtime launch profile does not match the signed operating scope."), {
      status: 409, code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
    });
  }

  const nowDate = now();
  const nowMs = nowDate.getTime();
  const signedNotAfterMs = Date.parse(payload.authorizationNotAfter);
  const claimedAuthExpiresMs = Date.parse(claim.authorizationExpiresAt ?? "");
  const effectiveExpiresMs = Math.min(signedNotAfterMs, claimedAuthExpiresMs);
  if (
    !Number.isFinite(claimedAuthExpiresMs) ||
    !Number.isFinite(signedNotAfterMs) ||
    claimedAuthExpiresMs - Date.parse(payload.issuedAt) > MAX_OPERATING_AUTHORIZATION_MS ||
    effectiveExpiresMs <= nowMs
  ) {
    throw Object.assign(new Error("Release authorization operating period has expired and requires renewal."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_EXPIRED",
    });
  }
  if (claimedMs > nowMs + 60_000) {
    throw Object.assign(new Error("Release authorization timestamp is in the future."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_EXPIRED",
    });
  }

  if (!claim.runtimeConfigDigest || payload.runtimeConfigDigest !== claim.runtimeConfigDigest) {
    throw Object.assign(new Error("Claimed runtimeConfigDigest missing or diverges from signed envelope."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
    });
  }
  if (requestedConfigDigest !== claim.runtimeConfigDigest) {
    throw Object.assign(new Error("Live runtime configuration digest does not match authorized release config."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
    });
  }

  const actualDeployments = claim.deployments ?? payload.deployments;
  if (
    !actualDeployments ||
    !REQUIRED_DEPLOYMENTS.every((key) => typeof actualDeployments[key] === "string" && SAFE_ID_PATTERN.test(actualDeployments[key]))
  ) {
    throw Object.assign(new Error("Claimed deployment bindings are incomplete."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH",
    });
  }

  if (input?.expectedDeployments !== undefined) {
    if (!input.expectedDeployments || typeof input.expectedDeployments !== "object") {
      throw Object.assign(new Error("Malformed expectedDeployments."), {
        status: 409,
        code: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH",
      });
    }
    const exp = input.expectedDeployments;
    for (const key of REQUIRED_DEPLOYMENTS) {
      if (typeof exp[key] === "string" && exp[key].trim() && exp[key].trim() !== actualDeployments[key]) {
        throw Object.assign(new Error(`Deployment mismatch for ${key}.`), {
          status: 409,
          code: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH",
        });
      }
    }
  }

  const remainingMs = effectiveExpiresMs - nowMs;
  const leaseExpiresMs = Math.min(nowMs + DEFAULT_LEASE_MS, effectiveExpiresMs);
  return {
    authorized: true,
    status: "RELEASE_AUTHORIZED",
    reason: "AUTHORIZED",
    releaseSha: claim.commitSha,
    treeSha: claim.treeSha,
    issuanceId: claim.issuanceId,
    receiptId: claim.receiptId,
    deployments: actualDeployments,
    scopeDigest: claim.scopeDigest,
    excludedCapabilities: payload.excludedCapabilities,
    ...launchProfile,
    policyDigest: claim.policyDigest,
    runtimeConfigDigest: claim.runtimeConfigDigest,
    authorizedAt: claim.claimedAt,
    envelopeExpiresAt: payload.expiresAt,
    authorizationExpiresAt: new Date(effectiveExpiresMs).toISOString(),
    remainingMs,
    renewalRecommended: remainingMs <= RENEWAL_WARNING_MS,
    verifiedAt: nowDate.toISOString(),
    leaseExpiresAt: new Date(leaseExpiresMs).toISOString(),
    revoked: false,
  };
}
