import { describe, expect, it } from "vitest";
import {
  evaluatePaystackCheckoutReadiness,
  evaluatePaystackOfflineStoreProofReadiness,
  resolvePaystackConfiguration,
  type PaystackCheckoutReadinessStateInput,
} from "@/lib/payments/providers/paystack/paystack-config";

const configuredButLocked: PaystackCheckoutReadinessStateInput = {
  code: "PAYSTACK",
  configured: true,
  active: false,
  environment: "production",
  errorCategory: "NONE",
  blockReason: "CONSOLIDATED_VALIDATION_NOT_APPROVED",
  credentialVersionConfigured: true,
  sourceAddressTrustConfigured: true,
  itnVerificationImplemented: true,
  productionValidationApproved: false,
};

describe("offline store proof versus live commercial authorization", () => {
  it("can prepare a rolled-back offline store proof before the grant without enabling a real payment", () => {
    expect(evaluatePaystackOfflineStoreProofReadiness(configuredButLocked)).toBe(true);
    expect(evaluatePaystackCheckoutReadiness(configuredButLocked)).toMatchObject({
      ready: false, active: false, reasonCode: "LIVE_CHECKOUT_NOT_AUTHORIZED",
    });
  });

  it.each([
    { configured: false },
    { errorCategory: "CONFIGURATION" },
    { credentialVersionConfigured: false },
    { sourceAddressTrustConfigured: false },
    { itnVerificationImplemented: false },
    { temporarySandboxExpired: true },
    { environment: "sandbox" },
    { blockReason: "COMMERCIAL_ACTIVATION_PAUSED" },
    { blockReason: "PAYSTACK_DISABLED" },
    { code: "OTHER" },
    { productionValidationApproved: undefined },
  ])("does not certify an invalid or unrelated configuration: %o", patch => {
    expect(evaluatePaystackOfflineStoreProofReadiness({ ...configuredButLocked, ...patch })).toBe(false);
  });

  it("retains tests with a genuinely enabled sandbox", () => {
    expect(evaluatePaystackOfflineStoreProofReadiness({
      code: "PAYSTACK", configured: true, active: true, environment: "sandbox", errorCategory: "NONE",
    })).toBe(true);
    expect(evaluatePaystackOfflineStoreProofReadiness(null)).toBe(false);
  });

  it("does not allow an unconfigured runtime to be used as offline evidence", () => {
    expect(evaluatePaystackOfflineStoreProofReadiness(resolvePaystackConfiguration({ PAYSTACK_MODE: "disabled" }).state)).toBe(false);
  });
});
