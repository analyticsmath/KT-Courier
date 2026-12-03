import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateMarketplaceCheckoutPublicGate, assertMarketplaceCheckoutProductionReady } from "@/lib/marketplace-checkout/production-lock";
import {
  computeLiveCommerceConfigDigest,
  type CommercialReleaseAuthorizationSnapshot,
} from "@/lib/runtime/commercial-release-authority";
const root = resolve(process.cwd());
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
describe("Phase 20 source contract", () => {
  it("uses a later additive migration and retains payment compatibility", () => {
    const migration = read(
      "prisma/migrations/20260717120000_phase20_marketplace_checkout/migration.sql",
    );
    expect(migration).toMatch(/ALTER COLUMN "orderId" DROP NOT NULL/);
    expect(migration).toMatch(/marketplaceCheckoutId/);
    expect(migration).toMatch(/SALE_COMMITMENT/);
  });
  it("has no public mark-paid or fulfillment endpoint", () => {
    const routes = read(
      "app/api/checkout/[reference]/prepare-payment/route.ts",
    );
    expect(routes).not.toMatch(/mark-paid|finali[sz]e|fulfil/i);
  });
  it("enforces the canonical switch, runtime and provider readiness at checkout", () => {
    const now = new Date("2026-12-03T10:00:00.000Z");
    const env = { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", KT_COMMERCE_ENABLED: "true", PAYSTACK_MODE: "live", PAYSTACK_SECRET_KEY: "sk_live_unit_test_secret_fixture", PAYSTACK_PUBLIC_KEY: "pk_live_unit_test_public_fixture", PAYMENT_APP_ORIGIN: "https://www.ktcouriers.com", RAILWAY_GIT_COMMIT_SHA: "a".repeat(40) };
    const releaseAuthorization: CommercialReleaseAuthorizationSnapshot = {
      authorized: true,
      status: "RELEASE_AUTHORIZED",
      reason: "AUTHORIZED",
      releaseSha: "a".repeat(40),
      issuanceId: "issuance_source_audit_test_1",
      receiptId: "rcpt_source_audit_test_1",
      runtimeConfigDigest: computeLiveCommerceConfigDigest(env),
      deployments: {
        vercel: "dpl_source_audit_1",
        railwayWeb: "dep_web_audit_1",
        railwayOperations: "dep_ops_audit_1",
        railwayQuery: "dep_query_audit_1",
        railwayReleaseAuthority: "dep_ra_audit_1",
      },
      authorizedAt: new Date(now.getTime() - 60_000).toISOString(),
      authorizationExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
      verifiedAt: now.toISOString(),
      leaseExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
      revoked: false,
    };
    expect(evaluateMarketplaceCheckoutPublicGate(env)).toEqual({ enabled: false, blockReason: "RELEASE_AUTHORIZATION_REQUIRED" });
    expect(evaluateMarketplaceCheckoutPublicGate(env, { releaseAuthorization, now })).toEqual({ enabled: true, blockReason: null });
    expect(evaluateMarketplaceCheckoutPublicGate({ ...env, KT_COMMERCE_ENABLED: "false", CHECKOUT_PUBLIC_ENABLED: "true" }, { releaseAuthorization, now })).toEqual({ enabled: false, blockReason: "CHECKOUT_PUBLIC_DISABLED" });
    expect(evaluateMarketplaceCheckoutPublicGate({ ...env, KT_COMMERCE_ENABLED: undefined, CHECKOUT_PUBLIC_ENABLED: "true" }, { releaseAuthorization, now }).enabled).toBe(true);
    expect(evaluateMarketplaceCheckoutPublicGate({ ...env, KT_RUNTIME_ENV: "e2e" }, { releaseAuthorization, now }).enabled).toBe(false);
    expect(evaluateMarketplaceCheckoutPublicGate({ ...env, PAYSTACK_SECRET_KEY: "" }, { releaseAuthorization, now }).enabled).toBe(false);
    expect(evaluateMarketplaceCheckoutPublicGate({ ...env, PAYSTACK_SECRET_KEY: "sk_test_mismatch" }, { releaseAuthorization, now }).enabled).toBe(false);
    expect(() => assertMarketplaceCheckoutProductionReady("PAYMENT", { approved: true }, env)).toThrow(/PRODUCTION_TEST_APPROVAL_FORBIDDEN/);
  });
  it("keeps scripts dry-run and avoids an automatic unknown-payment release", () => {
    const script = read("scripts/expire-checkout-reservations.mjs");
    const support = read("scripts/marketplace-checkout-script-support.mjs");
    expect(script).toMatch(/"status"::text='ACTIVE'/);
    expect(support).toMatch(/dryRun/);
    expect(script).not.toMatch(/PAYMENT_PENDING_HOLD/);
  });
});
