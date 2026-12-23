import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as getPayfastItn, POST as postPayfastItn } from "@/app/api/payments/payfast/itn/route";
import { reconciliationPriority, reconciliationSummary } from "@/lib/payments/reconciliation-policy";
import { createProductionPaymentProviderRegistry } from "@/lib/payments/providers/payment-provider-registry";
import { buildServerPaymentCallbackUrls } from "@/lib/payments/return-url-policy";

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

describe("PayFast runtime retirement guards (P1-01)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("removes runtime PayFast dependencies from reconciliation, callbacks, subscriptions, pages, and compose", () => {
    const reconciliationService = readRepoFile("lib/services/payment-reconciliation.service.ts");
    expect(reconciliationService).not.toContain("payfast-reconciliation-policy");

    const returnUrlPolicy = readRepoFile("lib/payments/return-url-policy.ts");
    expect(returnUrlPolicy).not.toContain("payfast-callback-urls");
    expect(returnUrlPolicy).not.toContain("buildPayfastCallbackUrls");

    const subscriptionRoot = readRepoFile("lib/subscriptions/composition-root.ts");
    expect(subscriptionRoot).not.toContain("PayfastRecurringPaymentAdapter");
    expect(subscriptionRoot).not.toContain("resolvePayfastConfiguration");
    expect(subscriptionRoot).not.toContain("payfast-itn-application.service");

    const storeSubRoute = readRepoFile("app/api/store/subscription/prepare-payment/route.ts");
    const customerSubRoute = readRepoFile("app/api/subscriptions/customer/prepare-payment/route.ts");
    expect(storeSubRoute).not.toContain("/api/payments/payfast/itn");
    expect(customerSubRoute).not.toContain("/api/payments/payfast/itn");

    const payfastReturnPage = readRepoFile("app/(payments)/payments/payfast/return/page.tsx");
    const payfastCancelPage = readRepoFile("app/(payments)/payments/payfast/cancel/page.tsx");
    expect(payfastReturnPage).toContain("notFound()");
    expect(payfastReturnPage).not.toContain("getCustomerPaymentStatus");
    expect(payfastCancelPage).toContain("notFound()");
    expect(payfastCancelPage).not.toContain("getCustomerPaymentStatus");

    expect(existsSync(path.resolve(process.cwd(), "components/payments/PayfastAutoSubmitForm.tsx"))).toBe(false);
    for (const retiredPath of [
      "lib/payments/providers/payfast",
      "lib/refunds/providers/payfast",
      "lib/subscriptions/providers/payfast-recurring-adapter.ts",
      "lib/subscriptions/providers/payfast-recurring-api.ts",
      "lib/services/payfast-itn-verification.service.ts",
      "lib/services/payfast-checkout.service.ts",
    ]) expect(existsSync(path.resolve(process.cwd(), retiredPath))).toBe(false);
    for (const example of [".env.example", ".env.docker.example", ".env.staging.example"]) {
      expect(readRepoFile(example)).not.toMatch(/^PAYFAST_/m);
    }

    const compose = readRepoFile("compose.yml");
    expect(compose).not.toContain("PAYFAST_MERCHANT_ID");
    expect(compose).not.toContain("PAYFAST_MERCHANT_KEY");
    expect(compose).not.toContain("PAYFAST_PASSPHRASE");

    const runbook = readRepoFile("docs/operations/deployment-runbook.md");
    expect(runbook).not.toContain("PayFast ITN logs");
  });

  it("rejects PAYFAST at payment provider registry and server callback URL builder", () => {
    vi.stubEnv("KT_RUNTIME_ENV", "e2e");
    vi.stubEnv("PAYMENT_APP_ORIGIN", "http://localhost:3200");

    const registry = createProductionPaymentProviderRegistry();
    expect(() => registry.getAdapter("PAYFAST" as never)).toThrowError(/no longer supported|permanently retired/i);

    expect(() => buildServerPaymentCallbackUrls("pay_abcdefghijklmnop", "PAYFAST" as never)).toThrowError(
      /permanently retired|not supported/i,
    );
  });

  it("returns 410 Gone with no-store headers on retired /api/payments/payfast/itn handlers", async () => {
    const postResponse = await postPayfastItn();
    expect(postResponse.status).toBe(410);
    expect(postResponse.headers.get("cache-control")).toBe("no-store, max-age=0");
    expect(await postResponse.text()).toContain("permanently retired");

    const getResponse = await getPayfastItn();
    expect(getResponse.status).toBe(410);
    expect(getResponse.headers.get("cache-control")).toBe("no-store, max-age=0");
  });

  it("produces Paystack-first reconciliation copy without leaking PayFast labels on active paths", () => {
    expect(reconciliationPriority("PROVIDER_REFERENCE_CONFLICT")).toBe("CRITICAL");
    expect(reconciliationSummary("AMOUNT_MISMATCH")).toMatch(/^Paystack transaction amount/i);
    expect(reconciliationSummary("AMOUNT_MISMATCH", "PAYSTACK")).not.toMatch(/payfast/i);
    expect(reconciliationSummary("AMOUNT_MISMATCH", "PAYFAST")).toMatch(/^Historical PayFast transaction amount/i);
  });
});

it("allows historical receipt filters while rejecting a retired configuration or sale", async () => {
  const { PaymentProviderRegistry } = await import("@/lib/payments/providers/payment-provider-registry");
  const { CreateProviderSessionSchema, PaymentListQuerySchema } = await import("@/lib/validation/payments");
  const { PaymentWebhookListQuerySchema, PaymentReconciliationListQuerySchema } = await import("@/lib/validation/payment-confirmation");
  for (const filter of [PaymentListQuerySchema, PaymentWebhookListQuerySchema, PaymentReconciliationListQuerySchema]) {
    expect(filter.safeParse({ provider: "PAYFAST" }).success).toBe(true);
  }
  expect(CreateProviderSessionSchema.safeParse({ paymentId: "payment", idempotencyKey: "replay-old", provider: "PAYFAST" }).success).toBe(false);
  expect(() => new PaymentProviderRegistry({ configuration: [{ code: "PAYFAST", active: true } as never] })).toThrow(/Only Paystack/);
});
