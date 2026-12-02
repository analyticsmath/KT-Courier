import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveQaAcceptanceLaneConfig,
  resolveQaPaystackRuntimeConfig,
} from "@/lib/qa-acceptance/config";
import { disposableBrowserPrivateMediaAllowed } from "@/lib/private-media/disposable-private-media-policy";
import { disposableBrowserCatalogMediaAllowed } from "@/lib/catalog/media/disposable-catalog-media-policy";
import { isQaOperationalE2eSecurityEmailRuntime } from "@/lib/testing/disposable-security-email-policy";
import { isLoopbackTestVerifierAllowed } from "@/lib/production-readiness/verification-adapters.server";

describe("qa-operational profile isolation & production fail-closed overrides", () => {
  const safeQaE2eEnv = {
    NODE_ENV: "test",
    KT_RUNTIME_ENV: "e2e",
    KT_DATABASE_CLASSIFICATION: "test",
    KT_NETWORK_DISABLED: "true",
    KT_E2E_PRIVATE_MEDIA_LOCAL: "true",
    PRIVATE_MEDIA_LOCAL_DIR: "/tmp/kt-couriers-e2e-private-media",
    CATALOG_MEDIA_STORAGE: "filesystem",
    CATALOG_MEDIA_LOCAL_DIR: "/tmp/kt-couriers-e2e-catalog-media",
    DATABASE_URL: "postgresql://kt_phase75_e2e:phase75_e2e_disposable_only@127.0.0.1:5432/kt_phase75_e2e?schema=public",
    PAYMENT_APP_ORIGIN: "http://localhost:3200",
    EMAIL_PROVIDER: "console",
    PAYSTACK_MODE: "test",
    PAYSTACK_SECRET_KEY: "",
    QA_ACCEPTANCE_LANE_ENABLED: "true",
    PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED: "true",
    PAYSTACK_ACCEPTANCE_SANDBOX_SECRET_KEY: "sk_test_e2e_qa_sandbox_local_1234",
    KT_E2E_PAYSTACK_BASE_URL: "http://127.0.0.1:4299",
  } as const;

  it("allows loopback Paystack stub and disposable security email only under isolated E2E classification", () => {
    expect(resolveQaPaystackRuntimeConfig(safeQaE2eEnv)).toMatchObject({
      secretKey: "sk_test_e2e_qa_sandbox_local_1234",
      apiBaseUrl: "http://127.0.0.1:4299",
      mode: "test",
      environment: "sandbox",
    });
    expect(isQaOperationalE2eSecurityEmailRuntime(safeQaE2eEnv)).toBe(true);
    expect(disposableBrowserPrivateMediaAllowed(safeQaE2eEnv)).toBe(true);
  });

  it("overrides QA stub, email, and disposable media flags when production runtime or database classification is set", () => {
    for (const prodOverride of [
      { KT_RUNTIME_ENV: "production" },
      { KT_DATABASE_CLASSIFICATION: "production" },
      { KT_RUNTIME_ENV: "production", KT_DATABASE_CLASSIFICATION: "production" },
      { DATABASE_URL: "postgresql://produser:secret@db.internal:5432/kt_production?schema=public" },
    ]) {
      const env = { ...safeQaE2eEnv, ...prodOverride };
      expect(resolveQaPaystackRuntimeConfig(env).apiBaseUrl).toBe("https://api.paystack.co");
      expect(isQaOperationalE2eSecurityEmailRuntime(env)).toBe(false);
    }

    expect(
      disposableBrowserPrivateMediaAllowed({ ...safeQaE2eEnv, NODE_ENV: "production" }),
    ).toBe(false);
    expect(
      disposableBrowserPrivateMediaAllowed({ ...safeQaE2eEnv, KT_RUNTIME_ENV: "production" }),
    ).toBe(false);
    expect(
      disposableBrowserCatalogMediaAllowed({ ...safeQaE2eEnv, NODE_ENV: "production", KT_RUNTIME_ENV: "production" }),
    ).toBe(false);
  });

  it("rejects PAYSTACK_TEMPORARY_SANDBOX_ENABLED and same live/sandbox key in production", () => {
    const tempEnabled = resolveQaAcceptanceLaneConfig({
      ...safeQaE2eEnv,
      KT_RUNTIME_ENV: "production",
      PAYSTACK_TEMPORARY_SANDBOX_ENABLED: "true",
      PAYSTACK_SECRET_KEY: "sk_live_distinct_key_9999",
    });
    expect(tempEnabled.eligible).toBe(false);

    const sameKey = resolveQaAcceptanceLaneConfig({
      ...safeQaE2eEnv,
      KT_RUNTIME_ENV: "production",
      PAYSTACK_SECRET_KEY: "sk_test_e2e_qa_sandbox_local_1234",
    });
    expect(sameKey.eligible).toBe(false);
  });

  it("keeps default compose.e2e.yml fail-closed without QA acceptance overrides", () => {
    const baseCompose = readFileSync(path.join(process.cwd(), "compose.e2e.yml"), "utf8");
    const qaOverlay = readFileSync(path.join(process.cwd(), "compose.e2e.qa-operational.yml"), "utf8");
    expect(baseCompose).not.toContain("QA_ACCEPTANCE_LANE_ENABLED: \"true\"");
    expect(baseCompose).not.toContain("PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED: \"true\"");
    expect(baseCompose).not.toContain("KT_E2E_PAYSTACK_BASE_URL");
    expect(baseCompose).not.toContain("qa-paystack-stub");

    expect(qaOverlay).toContain("QA_ACCEPTANCE_LANE_ENABLED: \"true\"");
    expect(qaOverlay).toContain("PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED: \"true\"");
    expect(qaOverlay).toContain("KT_E2E_PAYSTACK_ACCEPTANCE: \"false\"");
    expect(qaOverlay).toContain("qa-paystack-stub:");
    expect(qaOverlay).toContain("network_mode: \"service:app\"");
  });

  it("denies loopback CI/parity verifier override outside strict disposable E2E runtime", () => {
    const allowedEnv = {
      ...safeQaE2eEnv,
      KT_E2E_ALLOW_LOOPBACK_VERIFIER: "true",
    };
    expect(isLoopbackTestVerifierAllowed(allowedEnv)).toBe(true);
    expect(isLoopbackTestVerifierAllowed({ ...allowedEnv, KT_RUNTIME_ENV: "production" })).toBe(false);
    expect(isLoopbackTestVerifierAllowed({ ...allowedEnv, KT_DATABASE_CLASSIFICATION: "production" })).toBe(false);
    expect(isLoopbackTestVerifierAllowed({ ...allowedEnv, NODE_ENV: "production" })).toBe(false);
    expect(isLoopbackTestVerifierAllowed({ ...allowedEnv, KT_NETWORK_DISABLED: "false" })).toBe(false);
  });
});
