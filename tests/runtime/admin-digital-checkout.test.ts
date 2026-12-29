import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { NextRequest } from "next/server";
import { POST } from "@/app/api/admin/production-readiness/control/route";
import { readCheckoutControlPanel } from "@/lib/production-readiness/checkout-control.server";
import { GOVERNED_COMMERCE_CONTROL_KEY, GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY } from "@/lib/governance/commercial-scope";
import { evaluateLiveCommerceActivation, resolvePublicCheckoutSurfaceContext, resolveVerifiedCommercialReleaseAuthorization } from "@/lib/runtime/commercial-release-authority.server";
import { validateCommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
import { evaluateCommerceActivation } from "@/lib/runtime/commerce-activation";
import { createAuthorizedProductionPaymentProviderRegistry } from "@/lib/payments/providers/payment-provider-registry";
import { evaluateMarketplaceCheckoutPublicGate } from "@/lib/marketplace-checkout/production-lock";
import { newCommerceAdmissionBlockReason } from "@/lib/runtime/new-commerce-admission.server";

const fixture = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  const audit = vi.fn();
  const actor = { id: "owner", role: "SUPER_ADMIN" };
  const db = {
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        data.has(where.key) ? { value: data.get(where.key) } : null,
      upsert: async ({ create }: { create: { key: string; value: unknown } }) => data.set(create.key, create.value),
    },
    user: { findFirst: vi.fn() },
    adminActivityLog: { create: audit },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { data, db, audit, actor };
});
vi.mock("@/lib/services/parcel-handling.service", () => ({ effectiveParcelHandlingPolicy: async () => null }));
vi.mock("@/lib/db/prisma", () => ({ prisma: fixture.db }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: async () => ({ user: fixture.actor }) }));
vi.mock("@/lib/client-platform/api", () => ({
  json: (body: object, status = 200) => Response.json(body, { status }),
  mutation: async (request: Request) => ({ body: await request.json() }),
}));
vi.mock("@/lib/security/safe-remote-url", () => ({ assertSafeRemoteUrl: async (url: string) => new URL(url) }));

const request = (action = "ENABLE_DIGITAL", expectedVersion = 0, scopeVersion = 0) => POST(new Request("https://ktcouriers.example/api/admin/production-readiness/control", {
  method: "POST", body: JSON.stringify({ action, expectedVersion, scopeVersion, reason: "Owner selected checkout" }),
}) as NextRequest);
const authority = vi.fn();
const db = fixture.db as never;
beforeEach(() => {
  for (const [key, value] of Object.entries({
    NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", KT_RUNTIME_ENV: "production",
    KT_COMMERCIAL_LAUNCH_PROFILE: "CORE_PLATFORM", KT_COMMERCE_ENABLED: "true",
    PAYSTACK_MODE: "live", PAYSTACK_SECRET_KEY: "sk_live_synthetic_checkout_fixture",
    PAYSTACK_EFT_CHANNEL_ENABLED: "true", PAYMENT_APP_ORIGIN: "https://ktcouriers.example",
    RAILWAY_GIT_COMMIT_SHA: "a".repeat(40), KT_PARITY_VERIFIER_URL: "https://verifier.example/parity/verify",
    KT_PARITY_VERIFIER_TOKEN: "synthetic_local_test_value",
  })) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", authority.mockReset().mockImplementation(async () =>
    Response.json({ code: "RELEASE_AUTHORIZATION_NOT_FOUND" }, { status: 409 })));
  fixture.data.clear();
  fixture.actor.role = "SUPER_ADMIN";
  fixture.audit.mockClear();
  fixture.db.user.findFirst.mockResolvedValue({ id: "owner" });
  fixture.db.$transaction.mockImplementation(fn => fn(fixture.db));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Owner-operated production checkout", () => {
  it("opens only digital payments, without evidence uploads, live charges or a fabricated release receipt", async () => {
    expect(await readCheckoutControlPanel()).toMatchObject({ canEnableDigital: true, parcelOpen: false, shopOpen: false });
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("config");
    expect(fixture.audit).toHaveBeenCalledTimes(1);
    expect(fixture.data.size).toBe(1);
    expect(fixture.data.has(GOVERNED_COMMERCE_CONTROL_KEY)).toBe(true);
    expect(await readCheckoutControlPanel()).toMatchObject({ canEnableDigital: false, parcelOpen: true, shopOpen: true });
    const releaseAuthorization = await resolveVerifiedCommercialReleaseAuthorization();
    expect(releaseAuthorization).toMatchObject({ authorized: false, receiptId: null });
    expect(validateCommercialReleaseAuthorizationSnapshot(releaseAuthorization).ok).toBe(false);
    expect(evaluateCommerceActivation(process.env, { releaseAuthorization, codPolicyEligible: true }))
      .toMatchObject({ parcelCardAllowed: true, storeCardAllowed: true, codOffered: false, eftChannelAllowed: false });
    expect(evaluateMarketplaceCheckoutPublicGate(process.env, { releaseAuthorization }).enabled).toBe(true);
    expect(evaluateCommerceActivation(process.env, { releaseAuthorization: { ...releaseAuthorization } }).publicCheckoutExposed).toBe(false);
    const registry = await createAuthorizedProductionPaymentProviderRegistry();
    expect(registry.readiness()[0]).toMatchObject({ active: true, eftReadiness: { ready: false } });
    for (const operation of ["PARCEL_CARD_CHECKOUT", "PARCEL_DIGITAL_BOOKING", "PARCEL_WALLET_CHECKOUT", "MARKETPLACE_CHECKOUT"] as const)
      expect(await newCommerceAdmissionBlockReason(operation, { db })).toBeNull();
    for (const operation of ["COD", "PARCEL_EFT_CHECKOUT", "ADVERTISING_CHECKOUT"] as const)
      expect(await newCommerceAdmissionBlockReason(operation, { db })).toBe("COMMERCIAL_OPERATION_OUTSIDE_RELEASE_SCOPE");
    for (const marketplaceChannel of ["COD", "EFT"] as const)
      expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db, marketplaceChannel })).toBe("COMMERCIAL_OPERATION_OUTSIDE_RELEASE_SCOPE");
    expect(authority.mock.calls.every(([url]) => String(url).endsWith("/authorizations/verify"))).toBe(true);
  });
  it("leaves a first core proposal untouched, invalidates on change and never adopts a revoked scope", async () => {
    const draft = {
      status: "DRAFT_REQUESTED", mode: "CORE_LAUNCH_V1", version: 1,
      excludedCapabilities: ["ADVERTISING", "PROMOTERS", "SUBSCRIPTIONS"],
      requestedAt: "2026-10-01T01:00:00Z", requestedByUserId: "maker", reason: "Review core services",
      approvedAt: null, approvedByUserId: null, approvalNote: null, revokedAt: null, revokedByUserId: null,
    };
    fixture.data.set(GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY, draft);
    expect((await request()).status).toBe(409);
    expect((await request("ENABLE_DIGITAL", 0, 1)).status).toBe(200);
    expect(await readCheckoutControlPanel()).toMatchObject({ parcelOpen: true, shopOpen: true });
    expect(fixture.data.get(GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY)).toEqual(draft);
    fixture.data.set(GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY, { ...draft, status: "REVOKED", version: 2 });
    expect(await readCheckoutControlPanel()).toMatchObject({ canEnableDigital: false, parcelOpen: false, shopOpen: false });
    expect((await request("ENABLE_DIGITAL", 1, 2)).status).toBe(409);
    expect(await newCommerceAdmissionBlockReason("PARCEL_CARD_CHECKOUT", { db, expectedScopeVersion: 1 })).toBe("RELEASE_AUTHORIZATION_SCOPE_MISMATCH");
  });
  it("respects a concurrent pause and allows recovery of an existing payment", async () => {
    expect((await request()).status).toBe(200);
    expect((await request("PAUSE", 1)).status).toBe(200);
    expect((await request("RESUME", 1)).status).toBe(409);
    expect((await readCheckoutControlPanel()).parcelOpen).toBe(false);
    expect((await resolvePublicCheckoutSurfaceContext(null)).releaseAuthorization).toBeNull();
    expect(await newCommerceAdmissionBlockReason("PARCEL_DIGITAL_BOOKING", { db })).toBe("COMMERCIAL_ACTIVATION_PAUSED");
    expect(await newCommerceAdmissionBlockReason("FUNDED_LIABILITY_RECOVERY", { db })).toBeNull();
    expect((await request("RESUME", 2)).status).toBe(200);
    expect((await readCheckoutControlPanel()).shopOpen).toBe(true);
  });
  it("rejects a delegated reviewer, inactive owner and stale scope", async () => {
    fixture.actor.role = "ADMIN";
    expect((await request()).status).toBe(403);
    fixture.actor.role = "SUPER_ADMIN";
    fixture.db.user.findFirst.mockResolvedValueOnce(null);
    expect((await request()).status).toBe(403);
    fixture.data.set(GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY, { invalid: true });
    expect((await request()).status).toBe(409);
    expect(fixture.audit).not.toHaveBeenCalled();
  });
  it.each(["RELEASE_AUTHORIZATION_REVOKED", "RELEASE_AUTHORIZATION_AUDIT_INVALID", "RELEASE_AUTHORIZATION_EXPIRED", "RELEASE_AUTHORIZATION_CONFIG_MISMATCH"])("never treats %s as a missing issuance", async code => {
    expect((await request()).status).toBe(200);
    authority.mockImplementation(async () => Response.json({ code }, { status: 409 }));
    expect(await readCheckoutControlPanel()).toMatchObject({ canEnableDigital: false, shopOpen: false, parcelOpen: false });
    expect((await request("ENABLE_DIGITAL", 1)).status).toBe(409);
    authority.mockRejectedValue(new Error("offline"));
    expect((await evaluateLiveCommerceActivation()).publicCheckoutExposed).toBe(false);
  });
  it("keeps the owner decision across releases but refuses payment account changes and switch-off", async () => {
    expect((await request()).status).toBe(200);
    vi.stubEnv("RAILWAY_GIT_COMMIT_SHA", "b".repeat(40));
    expect((await evaluateLiveCommerceActivation()).parcelCardAllowed).toBe(true);
    vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_live_replacement_fixture");
    expect((await evaluateLiveCommerceActivation()).parcelCardAllowed).toBe(false);
    expect(await newCommerceAdmissionBlockReason("PARCEL_CARD_CHECKOUT", { db })).toBe("DIGITAL_CONFIG_CHANGED");
    vi.stubEnv("KT_COMMERCE_ENABLED", "false");
    expect((await request("ENABLE_DIGITAL", 1)).status).toBe(409);
  });
});

describe("Independent personal parcel deposit control", () => {
  const toggle = (enabled: boolean, version: number, policies = ["policy:1"]) => POST(new Request("https://ktcouriers.example/api/admin/production-readiness/control", {
    method: "POST", body: JSON.stringify({ action: enabled ? "ENABLE_PARCEL_COD" : "DISABLE_PARCEL_COD", expectedVersion: version, policies, scopeVersion: 0, reason: "Approved personal deposits" }),
  }) as NextRequest);
  it("binds the current reviewed split, keeps marketplace and EFT out, and rechecks funding", async () => {
    const reader = await import("@/lib/production-readiness/parcel-cod.server");
    const current = vi.spyOn(reader, "currentHalfDepositPolicies").mockResolvedValue(["policy:1"]);
    try {
      expect((await request()).status).toBe(200);
      fixture.actor.role = "ADMIN";
      expect((await toggle(true, 1)).status).toBe(403);
      fixture.actor.role = "SUPER_ADMIN";
      expect((await toggle(true, 1, ["other:1"])).status).toBe(409);
      expect((await toggle(true, 1)).status).toBe(200);
      const releaseAuthorization = await resolveVerifiedCommercialReleaseAuthorization({ bypassCache: true });
      expect(evaluateCommerceActivation(process.env, { releaseAuthorization, codPolicyEligible: true }))
        .toMatchObject({ parcelCardAllowed: true, codOffered: true, eftChannelAllowed: false });
      expect(evaluateCommerceActivation(process.env, { releaseAuthorization, codPolicyEligible: false }).codOffered).toBe(false);
      expect(releaseAuthorization.excludedCapabilities).toContain("COD_DEPOSIT_AND_CASH");
      expect(await newCommerceAdmissionBlockReason("COD", { db })).toBeTruthy();
      expect(await newCommerceAdmissionBlockReason("COD", { db, personalParcel: { stage: "booking" } })).toBeNull();
      expect(await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db, marketplaceChannel: "COD" })).toBeTruthy();
      const funding = () => newCommerceAdmissionBlockReason("COD", { db, personalParcel: { stage: "funding", transaction: db, pricingSnapshot: { paymentPolicy: { id: "policy", version: 1, mode: "DEPOSIT_PLUS_COD" } } } });
      expect(await funding()).toBeNull();
      current.mockResolvedValue(["policy:2"]);
      expect(await funding()).toBe("COD_POLICY_INELIGIBLE");
      expect((await toggle(false, 1)).status).toBe(409);
      expect((await toggle(false, 2)).status).toBe(200);
      expect(await funding()).toBeTruthy();
      expect((await readCheckoutControlPanel()).parcelOpen).toBe(true);
    } finally { current.mockRestore(); }
  });
});
