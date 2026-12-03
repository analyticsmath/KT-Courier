import { REQUIRED_DEPLOYMENTS, SHA_PATTERN, DIGEST_PATTERN, SAFE_ID_PATTERN, verifySignedEnvelope } from "./security.mjs";

const DEFAULT_LEASE_MS = 120_000;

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

  if (requestedConfigDigest && !DIGEST_PATTERN.test(requestedConfigDigest)) {
    throw Object.assign(new Error("Malformed runtimeConfigDigest."), {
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
  if (payload.commitSha !== releaseSha || payload.issuanceId !== claim.issuanceId) {
    throw Object.assign(new Error("Envelope metadata conflicts with claimed release authorization."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_SHA_MISMATCH",
    });
  }

  const auditRef = payload.evidence?.database_audit?.reference ?? null;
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

  const evidenceRefs = [
    envRecord.evidenceReference,
    ...Object.values(payload.evidence ?? {}).map((e) => e?.reference).filter(Boolean),
  ];
  const signerKeys = (envRecord.envelope.approvals ?? []).map((a) => a?.keyId).filter(Boolean);
  const auditDigest = payload.evidence?.database_audit?.digest ?? null;

  if (
    envRecord.revoked === true ||
    payload.revoked === true ||
    revocations.revokedIssuanceIds.includes(claim.issuanceId) ||
    evidenceRefs.some((ref) => revocations.revokedEvidenceReferences.includes(ref)) ||
    signerKeys.some((keyId) => revocations.revokedKeyIds.includes(keyId) || trust[keyId]?.revoked === true) ||
    storedAudit?.revoked === true ||
    (auditRef && revocations.revokedAuditReceiptIds?.includes(auditRef)) ||
    (auditDigest && revocations.revokedAuditReceiptIds?.includes(auditDigest))
  ) {
    throw Object.assign(new Error("Release authorization, signing key, evidence, or audit receipt has been revoked."), {
      status: 410,
      code: "RELEASE_AUTHORIZATION_REVOKED",
    });
  }

  const claimedMs = Date.parse(claim.claimedAt);
  if (!Number.isFinite(claimedMs)) {
    throw Object.assign(new Error("Claimed authorization timestamp is invalid."), {
      status: 409,
      code: "RELEASE_AUTHORIZATION_EXPIRED",
    });
  }

  verifySignedEnvelope(envRecord.envelope, trust, {
    enforceTimeWindow: true,
    nowMs: claimedMs,
  });

  const nowDate = now();
  const nowMs = nowDate.getTime();
  const authExpiresMs = Date.parse(claim.authorizationExpiresAt ?? "");
  if (!Number.isFinite(authExpiresMs) || authExpiresMs <= nowMs) {
    throw Object.assign(new Error("Release authorization has expired and requires fresh renewal."), {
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

  if (claim.runtimeConfigDigest) {
    if (!requestedConfigDigest || requestedConfigDigest !== claim.runtimeConfigDigest) {
      throw Object.assign(new Error("Live runtime configuration digest does not match authorized release config."), {
        status: 409,
        code: "RELEASE_AUTHORIZATION_CONFIG_MISMATCH",
      });
    }
  }

  if (input?.expectedDeployments && typeof input.expectedDeployments === "object") {
    const exp = input.expectedDeployments;
    const actual = claim.deployments ?? payload.deployments;
    for (const key of REQUIRED_DEPLOYMENTS) {
      if (typeof exp[key] === "string" && exp[key].trim() && exp[key].trim() !== actual?.[key]) {
        throw Object.assign(new Error(`Deployment mismatch for ${key}.`), {
          status: 409,
          code: "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH",
        });
      }
    }
  }

  return {
    authorized: true,
    status: "RELEASE_AUTHORIZED",
    reason: "AUTHORIZED",
    releaseSha: claim.commitSha,
    treeSha: claim.treeSha,
    issuanceId: claim.issuanceId,
    receiptId: claim.receiptId,
    deployments: claim.deployments,
    scopeDigest: claim.scopeDigest,
    policyDigest: claim.policyDigest,
    runtimeConfigDigest: claim.runtimeConfigDigest ?? null,
    authorizedAt: claim.claimedAt,
    authorizationExpiresAt: new Date(authExpiresMs).toISOString(),
    verifiedAt: nowDate.toISOString(),
    leaseExpiresAt: new Date(nowMs + DEFAULT_LEASE_MS).toISOString(),
    revoked: false,
  };
}
