import { describe, expect, it, vi } from "vitest";
import { readOptionalModuleActivation, resolveOptionalModuleRuntime } from "@/lib/governance/commercial-scope";
import { advertisingSigningSecret, promoterSigningSecret } from "@/lib/runtime/commercial-signing-secrets";
import { buildCapabilityMatrix } from "@/lib/production-readiness/capability-matrix.service";
import { capability } from "@/lib/production-readiness/contracts";

const now = new Date("2026-12-17T08:00:00.000Z");
const approved = {
  status: "APPROVED", requestedByUserId: "requester", requestedAt: "2026-12-16T08:00:00.000Z",
  reason: "Activate approved commercial programme", approvedByUserId: "reviewer",
  approvedAt: "2026-12-16T09:00:00.000Z", approvalNote: "Verified", revokedByUserId: null, revokedAt: null, version: 2,
};
const secret = "a-secure-test-key-for-signing-not-production";
const env = { NODE_ENV: "production", PROMOTER_REFERRAL_HMAC_SECRET: secret, AD_SECRET: secret };
function dbWith(value: unknown) {
  return { systemSetting: { findUnique: vi.fn().mockResolvedValue(value ? { value } : null) } } as never;
}

describe("commercial module runtime prerequisites", () => {
  it("distinguishes a valid signing secret from missing, weak or placeholder values", () => {
    expect(promoterSigningSecret({})).toBeNull();
    expect(advertisingSigningSecret({ AD_SECRET: "short" })).toBeNull();
    expect(advertisingSigningSecret({ AD_SECRET: "replace-with-a-random-signing-secret" })).toBeNull();
    expect(promoterSigningSecret(env)).toBe(secret);
    expect(advertisingSigningSecret(env)).toBe(secret);
  });

  it.each([
    ["PROMOTERS", "PROMOTER_REFERRAL_SIGNING_NOT_CONFIGURED"],
    ["ADVERTISING", "ADVERTISING_SIGNING_NOT_CONFIGURED"],
  ] as const)("requires signing configuration for %s even after independent approval", async (key, blockerCode) => {
    const db = dbWith(approved);
    expect(await readOptionalModuleActivation(key, { db, env: {}, now })).toMatchObject({
      approved: true, runtimeConfigured: false, active: false, blockerCode,
    });
    expect(await readOptionalModuleActivation(key, { db: dbWith(null), env: {}, now })).toMatchObject({
      approved: false, runtimeConfigured: false, active: false, blockerCode,
    });
    expect(await readOptionalModuleActivation(key, { db, env, now })).toMatchObject({
      approved: true, runtimeConfigured: true, active: true, blockerCode: null,
    });
    expect(await readOptionalModuleActivation(key, { db: dbWith({ ...approved, approvedByUserId: "requester" }), env, now })).toMatchObject({
      approved: false, active: false,
    });
  });

  it("keeps missing module configuration separate from module approval in the capability matrix", async () => {
    const [promotersActivation, advertisingActivation] = await Promise.all([
      readOptionalModuleActivation("PROMOTERS", { db: dbWith(approved), env: {}, now }),
      readOptionalModuleActivation("ADVERTISING", { db: dbWith(approved), env: {}, now }),
    ]);
    const matrix = buildCapabilityMatrix({
      now, releaseSha: "a".repeat(40), verifiedEngineeringSha: "a".repeat(40),
      capabilities: [capability("database", "READY", "CONFIGURED", "Available", "ENGINEERING")],
      acceptanceRecords: [],
      paystack: { code: "PAYSTACK", configured: false, active: false, credentialVersionConfigured: false, sourceAddressTrustConfigured: true, itnVerificationImplemented: true, productionValidationApproved: false, environment: "not-configured", errorCategory: "CONFIGURATION", blockReason: "PROVIDER_DISABLED" },
      promotersActivation, advertisingActivation, env: {},
    });
    expect(matrix.find(row => row.key === "PROMOTERS")).toMatchObject({ runtimeConfigured: false, adminPolicyEffective: true, eligibleForLiveUse: false, lastBlockerCode: "PROMOTER_REFERRAL_SIGNING_NOT_CONFIGURED" });
    expect(matrix.find(row => row.key === "ADVERTISING")).toMatchObject({ runtimeConfigured: false, adminPolicyEffective: true, eligibleForLiveUse: false, lastBlockerCode: "ADVERTISING_SIGNING_NOT_CONFIGURED" });
    expect(resolveOptionalModuleRuntime("SUBSCRIPTIONS", {}).configured).toBe(false);
  });
});
