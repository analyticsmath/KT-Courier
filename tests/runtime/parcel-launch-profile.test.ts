import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS, MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES,
  PARCEL_DIGITAL_ALLOWED_OPERATIONS,
  PARCEL_DIGITAL_EXCLUDED_CAPABILITIES,
} from "@/services/release-authority/src/launch-profiles.mjs";
import {
  evaluateGovernedCommercialLaunchScope,
  GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
  OPTIONAL_MODULE_SPECS,
  requestCommercialLaunchScope,
  reviewCommercialLaunchScope,
} from "@/lib/governance/commercial-scope";
import { resolveCommercialLaunchProfile, isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import { computeLiveCommerceConfigDigest, validateCommercialReleaseAuthorizationSnapshot, type CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
import { clearCommercialReleaseAuthorityCache, resolveVerifiedCommercialReleaseAuthorization, evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import { evaluateCommerceActivation } from "@/lib/runtime/commerce-activation";
import { newCommerceAdmissionBlockReason } from "@/lib/runtime/new-commerce-admission.server";
import { createAuthorizedProductionPaymentProviderRegistry } from "@/lib/payments/providers/payment-provider-registry";
import { assertMarketplaceCheckoutProductionReady, evaluateMarketplaceCheckoutPublicGate } from "@/lib/marketplace-checkout/production-lock";
import { capability } from "@/lib/production-readiness/contracts";
import { PARCEL_DIGITAL_DEFERRED_REGISTER_KEYS, reconcileBoardWithCapabilityMatrix, resolveExcludedCapabilityMatrixKeys } from "@/lib/production-readiness/reconciliation";
import type { CapabilityMatrixEntry } from "@/lib/production-readiness/capability-matrix.service";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(), upsert: vi.fn(), transaction: vi.fn(), executeRaw: vi.fn(), audit: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    systemSetting: { findUnique: mocks.findUnique, upsert: mocks.upsert },
    $transaction: mocks.transaction, $executeRaw: mocks.executeRaw,
    adminActivityLog: { create: mocks.audit },
  },
}));

const now = new Date("2026-12-16T00:00:00.000Z");
const env = {
  NODE_ENV: "production",
  KT_DATABASE_CLASSIFICATION: "production",
  KT_COMMERCE_ENABLED: "true",
  KT_COMMERCIAL_LAUNCH_PROFILE: "PARCEL_DIGITAL_V1",
  PAYSTACK_MODE: "live",
  PAYSTACK_SECRET_KEY: "sk_live_parcel_profile_fixture",
  PAYSTACK_PUBLIC_KEY: "pk_live_parcel_profile_fixture",
  PAYSTACK_EFT_CHANNEL_ENABLED: "true",
  PAYMENT_APP_ORIGIN: "https://ktcouriers.com",
  NEXT_PUBLIC_APP_URL: "https://ktcouriers.com",
  RAILWAY_GIT_COMMIT_SHA: "1234567890abcdef1234567890abcdef12345678",
  RAILWAY_SERVICE_NAME: "web",
  RAILWAY_DEPLOYMENT_ID: "web-profile-fixture",
  KT_PARITY_VERIFIER_URL: "http://127.0.0.1:8999/v1/release-authority/parity/verify",
  KT_PARITY_VERIFIER_TOKEN: "profile_fixture_token_at_least_16_chars",
  KT_PARITY_VERIFIER_ALLOWED_HOSTS: "127.0.0.1",
};

function record(overrides: Record<string, unknown> = {}) {
  return {
    status: "APPROVED", mode: "PARCEL_DIGITAL_V1",
    excludedCapabilities: [...PARCEL_DIGITAL_EXCLUDED_CAPABILITIES],
    requestedByUserId: "maker", requestedAt: "2026-12-01T10:00:00.000Z",
    reason: "Parcel card and wallet launch with store and cash disabled",
    approvedByUserId: "checker", approvedAt: "2026-12-01T11:00:00.000Z",
    approvalNote: "Reviewed parcel delivery scope", revokedByUserId: null, revokedAt: null, version: 2,
    ...overrides,
  };
}
function snapshot(overrides: Partial<CommercialReleaseAuthorizationSnapshot> = {}): CommercialReleaseAuthorizationSnapshot {
  return {
    authorized: true, status: "RELEASE_AUTHORIZED", reason: "AUTHORIZED",
    releaseSha: env.RAILWAY_GIT_COMMIT_SHA, issuanceId: "issuance-profile-fixture-0001", receiptId: "rcpt_profile_fixture_0001",
    runtimeConfigDigest: computeLiveCommerceConfigDigest(env),
    deployments: { railwayWeb: env.RAILWAY_DEPLOYMENT_ID },
    authorizedAt: "2026-12-15T12:00:00.000Z", authorizationExpiresAt: "2026-12-20T12:00:00.000Z",
    verifiedAt: now.toISOString(), leaseExpiresAt: "2026-12-16T00:01:00.000Z",
    launchProfile: "PARCEL_DIGITAL_V1", launchScopeVersion: 2,
    allowedOperations: [...PARCEL_DIGITAL_ALLOWED_OPERATIONS], scopeDigest: "a".repeat(64),
    ...overrides,
  };
}

let stored: Record<string, unknown> | null;
beforeEach(() => {
  clearCommercialReleaseAuthorityCache();
  stored = record();
  mocks.findUnique.mockReset().mockImplementation(async ({ where }: { where: { key: string } }) =>
    where.key === GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY && stored ? { value: stored } : null);
  mocks.upsert.mockReset().mockImplementation(async ({ update }: { update: { value: Record<string, unknown> } }) => {
    stored = update.value; return { value: stored };
  });
  mocks.executeRaw.mockReset().mockResolvedValue(1);
  mocks.audit.mockReset().mockResolvedValue({});
  const db = {
    systemSetting: { findUnique: mocks.findUnique, upsert: mocks.upsert },
    $executeRaw: mocks.executeRaw, adminActivityLog: { create: mocks.audit },
  };
  mocks.transaction.mockReset().mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
});

describe("signed parcel digital release scope", () => {
  it("requires a separate maker and reviewer before a parcel scope becomes effective", async () => {
    stored = null;
    const draft = await requestCommercialLaunchScope("maker", {
      mode: "PARCEL_DIGITAL_V1", expectedVersion: 0, reason: "Deliver parcels using card and wallet only",
    }, { now });
    expect(draft).toMatchObject({ mode: "PARCEL_DIGITAL_V1", status: "DRAFT_REQUESTED", approved: false, version: 1 });
    await expect(reviewCommercialLaunchScope("maker", {
      expectedVersion: 1, action: "APPROVE", reason: "Reviewed parcel release",
    }, { now })).rejects.toMatchObject({ code: "COMMERCIAL_SCOPE_SELF_APPROVAL_FORBIDDEN" });
    const approved = await reviewCommercialLaunchScope("checker", {
      expectedVersion: 1, action: "APPROVE", reason: "Independently reviewed parcel release",
    }, { now });
    expect(approved).toMatchObject({ mode: "PARCEL_DIGITAL_V1", approved: true, version: 2 });
    expect(approved.excludedCapabilities).toEqual([...PARCEL_DIGITAL_EXCLUDED_CAPABILITIES].sort());
  });

  it.each([
    record({ excludedCapabilities: ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"] }),
    record({ mode: "CORE_LAUNCH_V1" }),
    record({ approvedByUserId: "maker" }),
    record({ status: "REVOKED", revokedByUserId: "checker", revokedAt: now.toISOString() }),
  ])("does not approve malformed, self-approved, or revoked scope records", value => {
    expect(evaluateGovernedCommercialLaunchScope(value, now).approved).toBe(false);
  });

  it("binds the configuration digest to parcel scope and fails unknown profile names closed", () => {
    expect(computeLiveCommerceConfigDigest(env)).not.toBe(computeLiveCommerceConfigDigest({ ...env, KT_COMMERCIAL_LAUNCH_PROFILE: "" }));
    expect(resolveCommercialLaunchProfile({ KT_COMMERCIAL_LAUNCH_PROFILE: "PARCEL_DIGITAL_V2" })).toBe("INVALID");
    expect(isCommercialOperationIncluded("PARCEL_CARD_CHECKOUT", { KT_COMMERCIAL_LAUNCH_PROFILE: "typo" })).toBe(false);
  });

  it.each([
    { launchProfile: null },
    { launchProfile: "CORE_PLATFORM" as const },
    { launchScopeVersion: null },
    { allowedOperations: [...PARCEL_DIGITAL_ALLOWED_OPERATIONS, "MARKETPLACE_CHECKOUT"] },
    { scopeDigest: null },
  ])("rejects absent, broadened, or malformed signed scope claims", changes => {
    expect(validateCommercialReleaseAuthorizationSnapshot(snapshot(changes), { source: env, now })).toMatchObject({ ok: false, reason: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" });
  });

  it("permits only parcel card/wallet while closing store, EFT, and cash even when their old flags are true", () => {
    const activation = evaluateCommerceActivation(env, {
      releaseAuthorization: snapshot(), now, codPolicyEligible: true, storePolicyEligible: true,
    });
    expect(activation).toMatchObject({ publicCheckoutExposed: true, parcelCardAllowed: true, storeCardAllowed: false, codOffered: false, eftChannelAllowed: false });
    expect(isCommercialOperationIncluded("PARCEL_WALLET_CHECKOUT", env)).toBe(true);
    expect(evaluateMarketplaceCheckoutPublicGate(env, { releaseAuthorization: snapshot(), now }))
      .toMatchObject({ enabled: false, blockReason: "MARKETPLACE_OUTSIDE_RELEASE_SCOPE" });
    expect(() => assertMarketplaceCheckoutProductionReady("PAYMENT", { controlledAcceptanceApproved: true }, env))
      .toThrow("MARKETPLACE_OUTSIDE_RELEASE_SCOPE");
  });

  it.each(["ORDER_FINALIZATION", "SETTLEMENT", "CANCELLATION"] as const)("keeps independently verified funded liability %s available", operation => {
    expect(() => assertMarketplaceCheckoutProductionReady(operation, { existingPaidLiabilityApproved: true }, env)).not.toThrow();
  });

  it("sends the expected profile to the authority and stops using its cached lease on scope revocation", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(snapshot()), { status: 200 }));
    const approved = await resolveVerifiedCommercialReleaseAuthorization({ env, now, allowLoopbackForTest: true, fetchImpl });
    expect(approved.authorized).toBe(true);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ expectedLaunchProfile: "PARCEL_DIGITAL_V1" });
    stored = record({ status: "REVOKED", version: 3, revokedByUserId: "checker", revokedAt: now.toISOString() });
    const revoked = await resolveVerifiedCommercialReleaseAuthorization({ env, now, allowLoopbackForTest: true, fetchImpl });
    expect(revoked).toMatchObject({ authorized: false, reason: "RELEASE_AUTHORIZATION_SCOPE_APPROVAL_REQUIRED" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not fall back to core authority when a present parcel approval is corrupted", async () => {
    stored = record({ approvedByUserId: "maker" });
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const result = await resolveVerifiedCommercialReleaseAuthorization({
      env: { ...env, KT_COMMERCIAL_LAUNCH_PROFILE: "" }, now, allowLoopbackForTest: true, fetchImpl,
    });
    expect(result).toMatchObject({ authorized: false, reason: "RELEASE_AUTHORIZATION_SCOPE_UNAVAILABLE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a signed scope version that no longer matches the independent approval", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(snapshot({ launchScopeVersion: 1 })), { status: 200 }));
    const result = await resolveVerifiedCommercialReleaseAuthorization({ env, now, allowLoopbackForTest: true, fetchImpl });
    expect(result).toMatchObject({ authorized: false, reason: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" });
  });

  it("denies a fresh admission after pause, while recovery does not consult new-admission controls", async () => {
    const db = {
      systemSetting: { findUnique: vi.fn(async () => { throw new Error("Control unavailable"); }) },
      $executeRaw: vi.fn(async () => 1),
    };
    expect(await newCommerceAdmissionBlockReason("PARCEL_CARD_CHECKOUT", { db: db as never, env }))
      .toBe("COMMERCIAL_ACTIVATION_PAUSED");
    db.systemSetting.findUnique.mockClear();
    expect(await newCommerceAdmissionBlockReason("FUNDED_LIABILITY_RECOVERY", { db: db as never, env })).toBeNull();
    expect(db.systemSetting.findUnique).not.toHaveBeenCalled();
  });

  it.each([undefined, 1, 2])("requires the current signed version under the transaction lock (presented %s)", async version => {
    stored = record({ version: 3 });
    const db = { systemSetting: { findUnique: mocks.findUnique }, $executeRaw: mocks.executeRaw };
    expect(await newCommerceAdmissionBlockReason("PARCEL_WALLET_CHECKOUT", {
      db: db as never, env, admission: { launchScopeVersion: version },
    })).toBe("RELEASE_AUTHORIZATION_SCOPE_MISMATCH");
  });

  it("reports the provider inactive when a persisted operator pause blocks new sessions", async () => {
    mocks.findUnique.mockResolvedValue({ value: {
      state: "PAUSED", paused: true, reason: "Operator emergency pause", updatedByUserId: "operator",
      updatedAt: now.toISOString(), version: 1,
    } });
    const registry = await createAuthorizedProductionPaymentProviderRegistry({ releaseAuthorization: snapshot(), now }, env);
    expect(registry.readiness()[0]).toMatchObject({ configured: true, active: false, blockReason: "COMMERCIAL_ACTIVATION_PAUSED" });
  });

  it("exposes card only to a server-verified controlled account while public commerce stays OFF", async () => {
    const closed = { ...env, KT_COMMERCE_ENABLED: "false" };
    const anonymous = await evaluateLiveCommerceActivation(closed, { now });
    expect(anonymous).toMatchObject({ publicCheckoutExposed: false, customerCheckoutAllowed: false, parcelCardAllowed: false });
    const enrolled = await evaluateLiveCommerceActivation(closed, { now, controlledAcceptanceApproved: true });
    expect(enrolled).toMatchObject({
      publicCheckoutExposed: false, controlledCheckoutEligible: true,
      customerCheckoutAllowed: true, parcelCardAllowed: true, storeCardAllowed: false, codOffered: false,
    });
    mocks.findUnique.mockResolvedValue({ value: {
      state: "PAUSED", paused: true, reason: "Emergency pause", updatedByUserId: "operator",
      updatedAt: now.toISOString(), version: 1,
    } });
    const paused = await evaluateLiveCommerceActivation(closed, { now, controlledAcceptanceApproved: true });
    expect(paused).toMatchObject({ publicCheckoutExposed: false, controlledCheckoutEligible: false, customerCheckoutAllowed: false, parcelCardAllowed: false });
  });

  it("keeps deferred store/cash blockers visible while requiring parcel commissions, settlement, and refunds", () => {
    const rows = (["PAYSTACK_CARD", "COD_DEPOSIT_AND_CASH", "STORE_CHECKOUT"] as const).map(key => ({
      key, label: key, sourceImplemented: true, isolatedTestPassSha: env.RAILWAY_GIT_COMMIT_SHA,
      runtimeConfigured: key === "PAYSTACK_CARD", externalEntitlementApproved: key === "PAYSTACK_CARD",
      adminPolicyEffective: key === "PAYSTACK_CARD", schedulerRegisteredAndHealthy: true,
      eligibleForLiveUse: key === "PAYSTACK_CARD", lastBlockerCode: key === "PAYSTACK_CARD" ? null : "APPROVAL_REQUIRED",
    })) satisfies CapabilityMatrixEntry[];
    const entries = [
      capability("approved_commission_plan", "READY", "APPROVED", "Driver commission reviewed", "FINANCE"),
      capability("settlement_acceptance", "READY", "APPROVED", "Settlement verified", "FINANCE"),
      capability("refund_acceptance", "READY", "APPROVED", "Wallet refund verified", "FINANCE"),
      capability("cod_policy", "BLOCKED_HUMAN_APPROVAL", "COD_APPROVAL_REQUIRED", "Cash still closed", "FINANCE"),
      capability("marketplace_commission_plan_coverage", "BLOCKED_HUMAN_APPROVAL", "STORE_COMMISSION_REQUIRED", "Stores still closed", "FINANCE"),
    ];
    const exclusions = resolveExcludedCapabilityMatrixKeys(PARCEL_DIGITAL_EXCLUDED_CAPABILITIES);
    const result = reconcileBoardWithCapabilityMatrix(entries, rows, exclusions, PARCEL_DIGITAL_DEFERRED_REGISTER_KEYS);
    expect(result).toMatchObject({ overallStatus: "READY", fullPlatformStatus: "BLOCKED", inScopeRegisterBlockers: [] });
    expect(result.fullPlatformRegisterBlockers).toContain("cod_policy");
    expect(result.fullPlatformMatrixBlockers).toContain("STORE_CHECKOUT");
    const refundBlocked = entries.map(entry => entry.key === "refund_acceptance"
      ? { ...entry, status: "BLOCKED_LIVE_ACCEPTANCE" as const } : entry);
    expect(reconcileBoardWithCapabilityMatrix(refundBlocked, rows, exclusions, PARCEL_DIGITAL_DEFERRED_REGISTER_KEYS).overallStatus).toBe("BLOCKED");
  });
});

describe("combined digital scope", () => {
  const combinedEnv = { ...env, KT_COMMERCIAL_LAUNCH_PROFILE: "MARKETPLACE_DIGITAL_V1" };
  const combinedRecord = () => record({ mode: "MARKETPLACE_DIGITAL_V1", excludedCapabilities: [...MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES] });
  const combinedSnapshot = () => snapshot({
    launchProfile: "MARKETPLACE_DIGITAL_V1",
    runtimeConfigDigest: computeLiveCommerceConfigDigest(combinedEnv),
    allowedOperations: [...MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS],
  });
  it("allows digital commerce with a matching signed grant, never COD or EFT", () => {
    const activation = evaluateCommerceActivation(combinedEnv, { now, releaseAuthorization: combinedSnapshot(), codPolicyEligible: true });
    expect(activation).toMatchObject({ parcelCardAllowed: true, storeCardAllowed: true, codOffered: false });
    expect(isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT", combinedEnv)).toBe(false);
    expect(isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", env)).toBe(false);
  });
  it("independently reviews the exact combined scope and binds it to the transaction", async () => {
    stored = null;
    const draft = await requestCommercialLaunchScope("maker", { mode: "MARKETPLACE_DIGITAL_V1", expectedVersion: 0, reason: "Launch digital parcel and marketplace" }, { now });
    expect(draft).toMatchObject({ approved: false, version: 1 });
    await expect(reviewCommercialLaunchScope("maker", { expectedVersion: 1, action: "APPROVE", reason: "Self approval forbidden" }, { now })).rejects.toMatchObject({ code: "COMMERCIAL_SCOPE_SELF_APPROVAL_FORBIDDEN" });
    expect(await reviewCommercialLaunchScope("checker", { expectedVersion: 1, action: "APPROVE", reason: "Independent digital release review" }, { now })).toMatchObject({ approved: true, version: 2, excludedCapabilities: [...MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES].sort() });
    const db = { systemSetting: { findUnique: mocks.findUnique }, $executeRaw: mocks.executeRaw };
    expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db: db as never, env: combinedEnv, expectedScopeVersion: 2 })).toBeNull();
    expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db: db as never, env: combinedEnv, expectedScopeVersion: 1 })).toBe("RELEASE_AUTHORIZATION_SCOPE_MISMATCH");
    stored = combinedRecord(); stored.status = "REVOKED";
    expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db: db as never, env: combinedEnv, expectedScopeVersion: 2 })).toBe("RELEASE_AUTHORIZATION_SCOPE_APPROVAL_REQUIRED");
    expect(await newCommerceAdmissionBlockReason("FUNDED_LIABILITY_RECOVERY", { db: db as never, env: combinedEnv })).toBeNull();
  });
  it("refuses a parcel grant as combined authority", async () => {
    stored = combinedRecord();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(snapshot()), { status: 200 }));
    expect((await resolveVerifiedCommercialReleaseAuthorization({ env: combinedEnv, now, allowLoopbackForTest: true, fetchImpl })).authorized).toBe(false);
  });
});


describe("core operating lease during a scope transition", () => {
  const coreEnv = { ...env, KT_COMMERCIAL_LAUNCH_PROFILE: "CORE_PLATFORM" };
  const db = { systemSetting: { findUnique: mocks.findUnique }, $executeRaw: mocks.executeRaw };

  it.each(["DRAFT_REQUESTED", "APPROVED", "REVOKED"])("blocks fresh parcel and marketplace admission with a %s scoped record", async status => {
    stored = record({
      status, mode: "MARKETPLACE_DIGITAL_V1",
      excludedCapabilities: [...MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES],
    });
    for (const operation of ["PARCEL_CARD_CHECKOUT", "PARCEL_WALLET_CHECKOUT", "MARKETPLACE_CHECKOUT"] as const) {
      expect(await newCommerceAdmissionBlockReason(operation, { db: db as never, env: coreEnv })).toBe("RELEASE_AUTHORIZATION_SCOPE_MISMATCH");
    }
    expect(await newCommerceAdmissionBlockReason("FUNDED_LIABILITY_RECOVERY", { db: db as never, env: coreEnv })).toBeNull();
  });

  it("binds an expanded core grant to the current approved scope and exact exclusions", async () => {
    stored = record({ mode: "FULL_COMMERCIAL_SCOPE", excludedCapabilities: [], version: 9 });
    const signed = snapshot({ launchProfile: "CORE_PLATFORM", launchScopeVersion: 9,
      allowedOperations: null, excludedCapabilities: [], runtimeConfigDigest: computeLiveCommerceConfigDigest(coreEnv) });
    const fetch = (value: typeof signed) => vi.fn(async () => new Response(JSON.stringify(value), { status: 200 }));
    expect((await resolveVerifiedCommercialReleaseAuthorization({ env: coreEnv, now, allowLoopbackForTest: true, fetchImpl: fetch(signed), bypassCache: true })).authorized).toBe(true);
    for (const mismatch of [{ ...signed, launchScopeVersion: 8 }, { ...signed, excludedCapabilities: ["ADVERTISING"] }]) {
      expect((await resolveVerifiedCommercialReleaseAuthorization({ env: coreEnv, now, allowLoopbackForTest: true, fetchImpl: fetch(mismatch), bypassCache: true })).authorized).toBe(false);
    }
  });

  it("requires signed expanded scope and separately activated advertising for fresh campaign payment", async () => {
    const campaignEnv = { ...coreEnv, AD_SECRET: "isolated-test-signing-key-at-least-32-characters" };
    stored = record({ mode: "FULL_COMMERCIAL_SCOPE", excludedCapabilities: [], version: 9 });
    expect(await newCommerceAdmissionBlockReason("ADVERTISING_CHECKOUT", { db: db as never, env: campaignEnv, expectedScopeVersion: null })).toBe("RELEASE_AUTHORIZATION_SCOPE_MISMATCH");
    const approved = { status: "APPROVED", requestedByUserId: "maker", requestedAt: "2026-12-01T10:00:00.000Z",
      reason: "Advertising module review", approvedByUserId: "checker", approvedAt: "2026-12-01T11:00:00.000Z",
      approvalNote: "Approved", revokedByUserId: null, revokedAt: null, version: 2 };
    mocks.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY ? { value: stored } :
      where.key === OPTIONAL_MODULE_SPECS.ADVERTISING.settingKey ? { value: approved } : null);
    expect(await newCommerceAdmissionBlockReason("ADVERTISING_CHECKOUT", { db: db as never, env: campaignEnv, expectedScopeVersion: 9 })).toBeNull();
    expect(await newCommerceAdmissionBlockReason("ADVERTISING_CHECKOUT", { db: db as never, env, expectedScopeVersion: 9 })).toBe("COMMERCIAL_OPERATION_OUTSIDE_RELEASE_SCOPE");
    stored = record({ mode: "CUSTOM", excludedCapabilities: ["ADVERTISING"], version: 10 });
    expect(await newCommerceAdmissionBlockReason("ADVERTISING_CHECKOUT", { db: db as never, env: campaignEnv, expectedScopeVersion: 10 })).toBe("ADVERTISING_OUTSIDE_RELEASE_SCOPE");
    expect(await newCommerceAdmissionBlockReason("FUNDED_LIABILITY_RECOVERY", { db: db as never, env: campaignEnv })).toBeNull();
  });

  it("keeps the default core scope usable and fails closed when the scope cannot be validated", async () => {
    stored = null;
    expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db: db as never, env: coreEnv })).toBeNull();
    stored = { corrupted: true };
    expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db: db as never, env: coreEnv })).toBe("RELEASE_AUTHORIZATION_SCOPE_UNAVAILABLE");
    expect(await newCommerceAdmissionBlockReason("PARCEL_CARD_CHECKOUT", { db: db as never, env: coreEnv })).toBe("RELEASE_AUTHORIZATION_SCOPE_UNAVAILABLE");
  });
});
