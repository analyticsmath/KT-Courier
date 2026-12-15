import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db/prisma", () => ({ prisma: { systemSetting: { findUnique: vi.fn(async () => null) } } }));
import {
  computeLiveCommerceConfigDigest,
  validateCommercialReleaseAuthorizationSnapshot,
  type CommercialReleaseAuthorizationSnapshot,
} from "@/lib/runtime/commercial-release-authority";
import {
  evaluateLiveCommerceActivation,
  resolveVerifiedCommercialReleaseAuthorization,
} from "@/lib/runtime/commercial-release-authority.server";
import { evaluateCommerceActivation } from "@/lib/runtime/commerce-activation";
import {
  resolvePaystackConfiguration,
  resolvePaystackStoredEventSecretKey,
  resolvePaystackWebhookSecretKey,
} from "@/lib/payments/providers/paystack/paystack-config";
import { evaluateRefundProductionReadiness } from "@/lib/refunds/refund-production-readiness";
import {
  assertMarketplaceCheckoutProductionReady,
  evaluateMarketplaceCheckoutPublicGate,
} from "@/lib/marketplace-checkout/production-lock";
import { finalizePaidMarketplaceCheckout } from "@/lib/marketplace-checkout/marketplace-checkout-finalization.service";

const ACTIVE_SHA = "e55900617c757e295e7840c85a5e5ab59630802b";

function baseLiveProdEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    KT_DATABASE_CLASSIFICATION: "production",
    KT_COMMERCE_ENABLED: "true",
    PAYSTACK_MODE: "live",
    PAYSTACK_SECRET_KEY: "sk_live_phase3_unit_fixture_secret_key",
    PAYSTACK_PUBLIC_KEY: "pk_live_phase3_unit_fixture_public_key",
    PAYSTACK_CREDENTIAL_VERSION: "v1",
    PAYMENT_APP_ORIGIN: "https://www.ktcouriers.com",
    NEXT_PUBLIC_APP_URL: "https://www.ktcouriers.com",
    KT_EXPECTED_AUDIT_CLASSIFICATION: "production",
    KT_EXPECTED_AUDIT_DATABASE: "postgres",
    RAILWAY_GIT_COMMIT_SHA: ACTIVE_SHA,
    RAILWAY_SERVICE_NAME: "web",
    RAILWAY_DEPLOYMENT_ID: "web-dep-1111",
    ...overrides,
  };
}

function validAuthSnapshot(
  env: Record<string, string | undefined>,
  now = new Date("2026-12-03T12:00:00.000Z"),
  overrides: Partial<CommercialReleaseAuthorizationSnapshot> = {},
): CommercialReleaseAuthorizationSnapshot {
  const nowMs = now.getTime();
  return {
    authorized: true,
    status: "RELEASE_AUTHORIZED",
    reason: "AUTHORIZED",
    releaseSha: env.RAILWAY_GIT_COMMIT_SHA ?? ACTIVE_SHA,
    issuanceId: "issuance-20261203-prod-0001",
    receiptId: "rcpt_0123456789abcdef01234567",
    runtimeConfigDigest: computeLiveCommerceConfigDigest(env),
    deployments: {
      vercel: "dpl_1111",
      railwayWeb: "web-dep-1111",
      railwayOperations: "ops-dep-1111",
      railwayQuery: "qry-dep-1111",
      railwayReleaseAuthority: "ra-dep-1111",
    },
    authorizedAt: new Date(nowMs - 60_000).toISOString(),
    authorizationExpiresAt: new Date(nowMs + 24 * 60 * 60_000).toISOString(),
    verifiedAt: new Date(nowMs - 5_000).toISOString(),
    leaseExpiresAt: new Date(nowMs + 115_000).toISOString(),
    revoked: false,
    ...overrides,
  };
}

describe("Decision 4: Commercial Release Authority Control-Plane Binding", () => {
  it("refuses KT_COMMERCE_ENABLED=true alone in production when release-authority receipt is absent", () => {
    const env = baseLiveProdEnv();
    const activation = evaluateCommerceActivation(env);
    expect(activation.globalRequested).toBe(true);
    expect(activation.publicCheckoutExposed).toBe(false);
    expect(activation.parcelCardAllowed).toBe(false);
    expect(activation.storeCardAllowed).toBe(false);
    expect(activation.eftChannelAllowed).toBe(false);
    expect(activation.codOffered).toBe(false);
    expect(activation.primaryBlockReason).toBe("RELEASE_AUTHORIZATION_REQUIRED");

    const paystack = resolvePaystackConfiguration(env);
    expect(paystack.state.active).toBe(false);
    expect(paystack.state.productionValidationApproved).toBe(false);
    expect(paystack.runtime?.secretKey).toBe(env.PAYSTACK_SECRET_KEY);

    const gate = evaluateMarketplaceCheckoutPublicGate(env);
    expect(gate.enabled).toBe(false);
    expect(() => assertMarketplaceCheckoutProductionReady("PAYMENT", undefined, env)).toThrow();
  });

  it("activates live public commerce only with a verified, non-expired, non-revoked matching receipt", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const env = baseLiveProdEnv();
    const auth = validAuthSnapshot(env, now);

    const activation = evaluateCommerceActivation(env, {
      releaseAuthorization: auth,
      parcelPolicyEligible: true,
      storePolicyEligible: true,
      codPolicyEligible: true,
      now,
    });
    expect(activation.publicCheckoutExposed).toBe(true);
    expect(activation.parcelCardAllowed).toBe(true);
    expect(activation.storeCardAllowed).toBe(true);
    expect(activation.codOffered).toBe(true);
    expect(activation.primaryBlockReason).toBeNull();

    const paystack = resolvePaystackConfiguration(env, { releaseAuthorization: auth, now });
    expect(paystack.state.active).toBe(true);
    expect(paystack.state.productionValidationApproved).toBe(true);
  });

  it("rejects expired, wrong-SHA, wrong-config, deployment-mismatched, replayed, and revoked receipts", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const env = baseLiveProdEnv();
    const valid = validAuthSnapshot(env, now);

    const cases: Array<[string, Partial<CommercialReleaseAuthorizationSnapshot> | undefined, Record<string, string | undefined>?, string?]> = [
      ["expired authorization window", { authorizationExpiresAt: new Date(now.getTime() - 1_000).toISOString() }, undefined, "RELEASE_AUTHORIZATION_EXPIRED"],
      ["oversized authorization window (>90d)", { authorizationExpiresAt: new Date(now.getTime() + 91 * 24 * 60 * 60_000).toISOString() }, undefined, "RELEASE_AUTHORIZATION_EXPIRED"],
      ["expired verification lease", { leaseExpiresAt: new Date(now.getTime() - 1_000).toISOString() }, undefined, "RELEASE_AUTHORIZATION_EXPIRED"],
      ["oversized lease TTL (>5m)", { verifiedAt: now.toISOString(), leaseExpiresAt: new Date(now.getTime() + 60 * 60_000).toISOString() }, undefined, "RELEASE_AUTHORIZATION_EXPIRED"],
      ["wrong SHA", { releaseSha: "f".repeat(40) }, undefined, "RELEASE_AUTHORIZATION_SHA_MISMATCH"],
      ["missing server SHA in production", undefined, { RAILWAY_GIT_COMMIT_SHA: undefined, VERCEL_GIT_COMMIT_SHA: undefined }, "RELEASE_AUTHORIZATION_SHA_MISMATCH"],
      ["null runtimeConfigDigest", { runtimeConfigDigest: null }, undefined, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH"],
      ["wrong runtimeConfigDigest", { runtimeConfigDigest: createHash("sha256").update("tampered").digest("hex") }, undefined, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH"],
      ["webhook secret rotation drift config mismatch", undefined, { PAYSTACK_WEBHOOK_SIGNING_SECRET: "whsec_rotated_secret" }, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH"],
      ["origin drift config mismatch", undefined, { PAYMENT_APP_ORIGIN: "https://ktcouriers.com" }, "RELEASE_AUTHORIZATION_CONFIG_MISMATCH"],
      ["null deployments in production", { deployments: null }, undefined, "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH"],
      ["deployment ID mismatch", { deployments: { ...valid.deployments, railwayWeb: "wrong-web-dep" } }, undefined, "RELEASE_AUTHORIZATION_DEPLOYMENT_MISMATCH"],
      ["revoked flag", { revoked: true }, undefined, "RELEASE_AUTHORIZATION_REVOKED"],
      ["replayed / malformed receipt", { receiptId: "bad" }, undefined, "RELEASE_AUTHORIZATION_REPLAYED"],
    ];

    for (const [label, authOverrides, envOverrides, expectedReason] of cases) {
      const testEnv = baseLiveProdEnv(envOverrides);
      const snapshot = { ...valid, ...authOverrides };
      const check = validateCommercialReleaseAuthorizationSnapshot(snapshot, { source: testEnv, now });
      expect(check.ok, `${label} must reject`).toBe(false);
      expect(check.reason, `${label} reason`).toBe(expectedReason);

      const activation = evaluateCommerceActivation(testEnv, { releaseAuthorization: snapshot, now });
      expect(activation.publicCheckoutExposed, `${label} must keep checkout closed`).toBe(false);
      expect(activation.primaryBlockReason).toBe(expectedReason);
    }

    const replayCheck = validateCommercialReleaseAuthorizationSnapshot(valid, {
      source: env,
      now,
      expectedIssuanceId: "issuance-different-other-release",
    });
    expect(replayCheck.ok).toBe(false);
    expect(replayCheck.reason).toBe("RELEASE_AUTHORIZATION_REPLAYED");
  });

  it("verifies against remote release-authority over HTTP, invalidates on revocation, and fails closed when unreachable", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const env = baseLiveProdEnv();
    let mode: "ok" | "revoked" | "wrong_sha" | "error" = "ok";

    const server = createServer((req, res) => {
      if (req.url === "/v1/release-authority/authorizations/verify" && req.method === "POST") {
        if (mode === "error") {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "AUTHORITY_DOWN" }));
          return;
        }
        if (mode === "revoked") {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "RELEASE_AUTHORIZATION_REVOKED", error: "Revoked" }));
          return;
        }
        if (mode === "wrong_sha") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(validAuthSnapshot(env, now, { releaseSha: "b".repeat(40) })));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(validAuthSnapshot(env, now)));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as { port: number };
    const authEnv = {
      ...env,
      KT_PARITY_VERIFIER_URL: `http://127.0.0.1:${port}/v1/release-authority/parity/verify`,
      KT_PARITY_VERIFIER_TOKEN: "test_authority_token_123456",
    };

    try {
      const okAuth = await evaluateLiveCommerceActivation(authEnv, {
        // This test exercises the remote authority; the pause boundary has its
        // own persisted-state and read-failure regressions.
        governedControlPaused: false,
        allowLoopbackForTest: true,
        bypassCache: true,
        now,
      });
      expect(okAuth.publicCheckoutExposed).toBe(true);

      mode = "revoked";
      const revAuth = await evaluateLiveCommerceActivation(authEnv, {
        // This test exercises the remote authority; the pause boundary has its
        // own persisted-state and read-failure regressions.
        governedControlPaused: false,
        allowLoopbackForTest: true,
        bypassCache: true,
        now,
      });
      expect(revAuth.publicCheckoutExposed).toBe(false);
      expect(revAuth.primaryBlockReason).toBe("RELEASE_AUTHORIZATION_REVOKED");

      mode = "wrong_sha";
      const badShaAuth = await evaluateLiveCommerceActivation(authEnv, {
        // This test exercises the remote authority; the pause boundary has its
        // own persisted-state and read-failure regressions.
        governedControlPaused: false,
        allowLoopbackForTest: true,
        bypassCache: true,
        now,
      });
      expect(badShaAuth.publicCheckoutExposed).toBe(false);
      expect(badShaAuth.primaryBlockReason).toBe("RELEASE_AUTHORIZATION_SHA_MISMATCH");

      mode = "error";
      const downAuth = await evaluateLiveCommerceActivation(authEnv, {
        // This test exercises the remote authority; the pause boundary has its
        // own persisted-state and read-failure regressions.
        governedControlPaused: false,
        allowLoopbackForTest: true,
        bypassCache: true,
        now,
      });
      expect(downAuth.publicCheckoutExposed).toBe(false);
      expect(downAuth.primaryBlockReason).toBe("RELEASE_AUTHORITY_UNREACHABLE");

      const unconf = await resolveVerifiedCommercialReleaseAuthorization({
        env,
        allowLoopbackForTest: true,
        bypassCache: true,
        now,
      });
      expect(unconf.authorized).toBe(false);
      expect(unconf.reason).toBe("RELEASE_AUTHORITY_UNREACHABLE");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("preserves instant KT_COMMERCE_ENABLED=false emergency shutoff and webhook/verify/refund capability even when authorized", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const env = baseLiveProdEnv({ KT_COMMERCE_ENABLED: "false" });
    const auth = validAuthSnapshot(env, now);

    const activation = await evaluateLiveCommerceActivation(env, {
      releaseAuthorization: auth,
      now,
    });
    expect(activation.globalRequested).toBe(false);
    expect(activation.publicCheckoutExposed).toBe(false);
    expect(activation.primaryBlockReason).toBe("CHECKOUT_PUBLIC_DISABLED");

    expect(resolvePaystackWebhookSecretKey(env)).toBe(env.PAYSTACK_SECRET_KEY);
    expect(resolvePaystackStoredEventSecretKey("PRODUCTION", true, env)).toBe(env.PAYSTACK_SECRET_KEY);
    expect(evaluateRefundProductionReadiness(env, "EXTERNAL_PROVIDER")).toMatchObject({
      externalRefundsActive: true,
      productionValidationApproved: true,
    });
  });

  it("allows finalizing existing paid marketplace liabilities even while public new commerce is shut off", async () => {
    const repo = {
      transaction: async <T>(work: () => Promise<T>) => work(),
      lockVerifiedSuccessfulPayment: async () => ({
        id: "pay-paid-1",
        publicReference: "PAY_PAID_1",
        status: "SUCCEEDED",
        amount: "100.00",
        currency: "ZAR",
        marketplaceCheckoutId: "chk-paid-1",
      }),
      lockCheckout: async () => null,
      lockReservation: async () => null,
      findOrderByCheckout: async () => ({ publicReference: "MPO_EXISTING_1" }),
      consumeReservation: async () => {},
      createMarketplaceOrder: async () => ({ id: "mo-1", publicReference: "MPO_EXISTING_1" }),
      createMarketplaceStoreOrder: async () => ({ id: "mso-1", publicReference: "MSO_EXISTING_1" }),
      createOrderLineEvidence: async () => {},
      createSettlementSnapshot: async () => {},
      completeCheckoutAndConvertCart: async () => {},
    };

    const result = await finalizePaidMarketplaceCheckout(repo, {
      paymentId: "pay-paid-1",
      checkoutId: "chk-paid-1",
      operationId: "finalize-existing-1",
      testApproval: { existingPaidLiabilityApproved: true },
    });
    expect(result).toEqual({ publicReference: "MPO_EXISTING_1", replayed: true });
  });
});
