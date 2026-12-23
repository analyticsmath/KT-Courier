import { describe, expect, it } from "vitest";
import { assertProductionConfiguration, evaluateProductionConfiguration } from "@/lib/config/production-validation";
import { getHealthPayload } from "@/lib/health/checks";
import { getReadinessLockRegistry, type ReadinessLockState } from "@/lib/security/integration-registry";

const productionBase = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://service:password@db.internal.example/kt_courier",
  NEXT_PUBLIC_APP_URL: "https://app.ktcouriers.example",
  REDIS_URL: "redis://cache.internal.example:6379/0",
  REPORT_ARTIFACT_STORAGE: "object",
  CHECKOUT_PUBLIC_ENABLED: "false",
  PAYFAST_MODE: "disabled",
};

describe("Phase 5 production readiness", () => {
  it.each([
    { KT_RUNTIME_ENV: "e2e" }, { KT_RUNTIME_ENV: "smoke" }, { NODE_ENV: "test" },
    { KT_RUNTIME_ENV: "staging-demo", KT_STAGING_DEMO_ENABLED: "true" },
  ])("test/staging flags cannot downgrade a protected production database: %j", flags => {
    const env = { ...productionBase, KT_DATABASE_CLASSIFICATION: "production", ...flags };
    expect(evaluateProductionConfiguration(env)).toMatchObject({ environment: "production", startupBlocked: true });
    expect(() => assertProductionConfiguration(env)).toThrow("RUNTIME_CLASSIFICATION_CONFLICT");
  });
  it.each([
    { RAILWAY_ENVIRONMENT_ID: "2226be2a-86f7-4590-a7b4-72aa54dccf52" },
    { RAILWAY_ENVIRONMENT_NAME: "production" },
  ])("production infrastructure independently rejects a copied e2e configuration: %j", identity => {
    expect(() => assertProductionConfiguration({ NODE_ENV: "production", KT_RUNTIME_ENV: "e2e", KT_DATABASE_CLASSIFICATION: "development", DATABASE_URL: "postgresql://synthetic:synthetic@localhost/kt_launch_test", ...identity })).toThrow("RUNTIME_CLASSIFICATION_CONFLICT");
  });
  it("retains explicitly disposable browser builds without granting production authority", () => {
    expect(evaluateProductionConfiguration({ NODE_ENV: "production", KT_RUNTIME_ENV: "e2e", KT_DATABASE_CLASSIFICATION: "development", DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1/kt_launch_test" })).toMatchObject({ environment: "test", startupBlocked: false });
  });
  it("retains the dedicated Docker smoke identity while denying smoke against protected data", () => {
    const env = { NODE_ENV: "production", KT_RUNTIME_ENV: "smoke", DATABASE_URL: "postgresql://kt_courier_baseline_smoke:synthetic@db/kt_courier_baseline_smoke" };
    expect(evaluateProductionConfiguration(env)).toMatchObject({ environment: "test", startupBlocked: false });
    expect(() => assertProductionConfiguration({ ...env, KT_DATABASE_CLASSIFICATION: "production" })).toThrow("RUNTIME_CLASSIFICATION_CONFLICT");
  });
  it("rejects placeholder or local production database configuration without disclosing it", () => {
    const assessment = evaluateProductionConfiguration({ ...productionBase, DATABASE_URL: "postgresql://USER:PASSWORD@localhost:5432/app" });
    expect(assessment.startupBlocked).toBe(true);
    expect(assessment.issues).toContainEqual(expect.objectContaining({ capability: "database", reasonCode: "DATABASE_URL_UNSAFE", blocks: "STARTUP" }));
    expect(JSON.stringify(assessment)).not.toContain("PASSWORD");
  });

  it("rejects deterministic and test-only runtime flags in production", () => {
    const assessment = evaluateProductionConfiguration({ ...productionBase, E2E_ROUTE_PROVIDER: "deterministic" });
    expect(assessment.issues).toContainEqual(expect.objectContaining({ reasonCode: "TEST_BYPASS_ENABLED", blocks: "STARTUP" }));
  });

  it("keeps optional email disabled without weakening required private-media readiness", () => {
    const assessment = evaluateProductionConfiguration({ ...productionBase, EMAIL_PROVIDER: "console" });
    expect(assessment.startupBlocked).toBe(false);
    expect(assessment.readinessBlocked).toBe(true);
    expect(assessment.issues).toContainEqual(expect.objectContaining({ capability: "transactional_email", blocks: "NONE" }));
    expect(assessment.issues).toContainEqual(expect.objectContaining({ capability: "private_media", reasonCode: "PRIVATE_MEDIA_STORAGE_UNCONFIGURED", blocks: "READINESS" }));
  });

  it("checks live provider configuration independently of checkout authorization", () => {
    const env = { ...productionBase, KT_DATABASE_CLASSIFICATION: "production",
      CHECKOUT_PUBLIC_ENABLED: "true", PAYSTACK_MODE: "live",
      PAYMENT_APP_ORIGIN: "https://ktcouriers.example", PAYSTACK_SECRET_KEY: "sk_live_fixture_for_static_probe" };
    const checkoutIssues = (input: typeof env) => evaluateProductionConfiguration(input).issues.filter(item => item.capability === "checkout");
    expect(checkoutIssues(env)).toEqual([]);
    // Legacy values cannot veto the explicit canonical switch during a rollout.
    expect(evaluateProductionConfiguration({ ...env, KT_COMMERCE_ENABLED: "true", CHECKOUT_PUBLIC_ENABLED: "false" }).issues)
      .toContainEqual(expect.objectContaining({ reasonCode: "CONFLICTING_COMMERCE_SWITCH_DEFINITIONS", blocks: "NONE" }));
    for (const change of [{ PAYSTACK_SECRET_KEY: "" }, { PAYSTACK_MODE: "test" }, { PAYMENT_APP_ORIGIN: "http://localhost" }]) {
      expect(checkoutIssues({ ...env, ...change })).toContainEqual(expect.objectContaining({ reasonCode: "PAYMENT_AUTHORITY_UNAVAILABLE" }));
    }
  });

  it("uses only the canonical readiness-lock state vocabulary", () => {
    const allowed: ReadinessLockState[] = ["READY", "SOURCE_COMPLETE_FINAL_VALIDATION_PENDING", "CREDENTIAL_PENDING", "INFRASTRUCTURE_PENDING", "PROVIDER_APPROVAL_PENDING", "DISABLED_BY_POLICY", "DEGRADED", "UNAVAILABLE"];
    for (const record of getReadinessLockRegistry()) expect(allowed).toContain(record.state);
  });

  it("does not disclose configuration in liveness output", () => {
    const health = getHealthPayload();
    expect(health).toEqual(expect.objectContaining({ status: "ok", service: "kt-couriers" }));
    expect(JSON.stringify(health)).not.toContain("environment");
    expect(JSON.stringify(health)).not.toContain("DATABASE_URL");
  });
});
