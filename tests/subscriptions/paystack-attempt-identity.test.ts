import { describe, expect, it } from "vitest";
import { subscriptionPaystackAttemptIdentity, subscriptionPaystackMerchantReference } from "@/lib/subscriptions/paystack-attempt-identity";

describe("subscription Paystack attempt identity", () => {
  it("derives a stable Paystack-compatible reference without lossy substitutions", () => {
    const ref = subscriptionPaystackMerchantReference("subinv_A-b_c");
    expect(ref).toMatch(/^sub-[0-9a-f]{64}$/);
    expect(subscriptionPaystackMerchantReference("subinv_A-b_c")).toBe(ref);
    expect(subscriptionPaystackMerchantReference("subinv_A-b-c")).not.toBe(ref);
  });
  it("binds the attempt to the configured provider environment and credential rotation", () => {
    const env = { NODE_ENV: "test", PAYSTACK_MODE: "test", PAYSTACK_SECRET_KEY: "sk_test_disposable_subscription_123", PAYMENT_APP_ORIGIN: "http://localhost:3000", PAYSTACK_CREDENTIAL_VERSION: "rotation-2" };
    expect(subscriptionPaystackAttemptIdentity("subinv_1", env)).toMatchObject({
      providerEnvironment: "SANDBOX",
      providerCredentialVersion: "rotation-2",
      configurationFingerprint: "paystack-v1:sandbox",
    });
    expect(() => subscriptionPaystackAttemptIdentity("subinv_1", { ...env, PAYSTACK_SECRET_KEY: "sk_live_wrong" })).toThrow(/configuration is unavailable/);
    expect(() => subscriptionPaystackAttemptIdentity("subinv_1", { NODE_ENV: "test" })).toThrow(/configuration is unavailable/);
  });
});
