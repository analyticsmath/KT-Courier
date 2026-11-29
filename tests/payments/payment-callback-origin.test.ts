import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPayfastCallbackUrls } from "@/lib/payments/providers/payfast/payfast-callback-urls";
import {
  buildMarketplacePaystackCallbackUrls,
  buildPaystackCallbackUrls,
} from "@/lib/payments/providers/paystack/paystack-callback-urls";
import {
  buildServerMarketplacePaymentCallbackUrls,
  buildServerPaymentCallbackUrls,
} from "@/lib/payments/return-url-policy";

const paymentReference = "pay_abcdefghijklmnop";

describe("payment callback origin policy", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("rejects remote HTTP callback origins even in the e2e runtime", () => {
    vi.stubEnv("KT_RUNTIME_ENV", "e2e");
    vi.stubEnv("PAYMENT_APP_ORIGIN", "http://payments.example.test");

    expect(() => buildPayfastCallbackUrls("http://payments.example.test", paymentReference)).toThrow();
    expect(() => buildPaystackCallbackUrls("http://payments.example.test", paymentReference)).toThrow();
    expect(() => buildMarketplacePaystackCallbackUrls("http://payments.example.test", paymentReference)).toThrow();
    expect(() => buildServerPaymentCallbackUrls(paymentReference)).toThrow();
    expect(() => buildServerPaymentCallbackUrls(paymentReference, "PAYFAST")).toThrow();
    expect(() => buildServerMarketplacePaymentCallbackUrls(paymentReference)).toThrow();
  });

  it("allows localhost callback origins for isolated e2e runs", () => {
    vi.stubEnv("KT_RUNTIME_ENV", "e2e");
    vi.stubEnv("PAYMENT_APP_ORIGIN", "http://localhost:3200");

    expect(buildPayfastCallbackUrls("http://localhost:3200", paymentReference).returnUrl)
      .toBe("http://localhost:3200/payments/payfast/return?payment=pay_abcdefghijklmnop");
    expect(buildPaystackCallbackUrls("http://localhost:3200", paymentReference).returnUrl)
      .toBe("http://localhost:3200/payments/paystack/return?payment=pay_abcdefghijklmnop");
    expect(buildMarketplacePaystackCallbackUrls("http://localhost:3200", paymentReference).returnUrl)
      .toBe("http://localhost:3200/checkout/paystack/return?payment=pay_abcdefghijklmnop");
    expect(buildServerPaymentCallbackUrls(paymentReference).returnUrl)
      .toBe("http://localhost:3200/payments/paystack/return?payment=pay_abcdefghijklmnop");
    expect(buildServerPaymentCallbackUrls(paymentReference, "PAYFAST").returnUrl)
      .toBe("http://localhost:3200/payments/payfast/return?payment=pay_abcdefghijklmnop");
    expect(buildServerMarketplacePaymentCallbackUrls(paymentReference).returnUrl)
      .toBe("http://localhost:3200/checkout/paystack/return?payment=pay_abcdefghijklmnop");
  });
});
