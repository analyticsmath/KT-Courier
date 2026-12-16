/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealSubscriptionAuthorization, subscriptionAuthorizationFingerprint } from "@/lib/subscriptions/providers/paystack-authorization-vault";
const mocks = vi.hoisted(() => ({ approve: vi.fn(), scope: vi.fn(), activate: vi.fn(), charge: vi.fn(), init: vi.fn() }));
vi.mock("@/lib/subscriptions/production-lock", () => ({ assertSubscriptionsGovernedReady: mocks.approve }));
vi.mock("@/lib/governance/commercial-scope", () => ({ readGovernedCommercialLaunchScope: mocks.scope }));
vi.mock("@/lib/runtime/commercial-release-authority.server", () => ({ evaluateLiveCommerceActivation: mocks.activate }));
vi.mock("@/lib/payments/providers/paystack/paystack-config", () => ({ resolvePaystackConfiguration: () => ({ runtime: { secretKey: "sk_test_fixture", environment: "sandbox", appOrigin: "https://example.test" } }) }));
vi.mock("@/lib/payments/providers/paystack/paystack-client", () => ({ PaystackClient: class { initializeTransaction = mocks.init; chargeReusableAuthorization = mocks.charge; }, validatePaystackAuthorizationUrl: (u: string) => u }));
import { createPaystackRecurringProvider } from "@/lib/subscriptions/providers/paystack-recurring-provider";
const token = { kind: "AUTHORIZED", email: "payer@example.test", environment: "SANDBOX", authorizationCode: "AUTH_123", signature: "SIG_123" } as const;
const input = { authorityReference: "auth-ref", invoiceReference: "inv-ref", paymentReference: "pay-ref", operationId: "renew-job", amount: "100.00", currency: "ZAR" } as const;
function fixture() {
  const authority = { publicReference: input.authorityReference, mode: "PLATFORM_SCHEDULED_TOKEN", status: "ACTIVE", providerTokenReferenceEncrypted: sealSubscriptionAuthorization(input.authorityReference, token), providerTokenFingerprint: subscriptionAuthorizationFingerprint(input.authorityReference, token) };
  const attempt = { id: "attempt-1", status: "REQUESTING", providerEnvironment: "SANDBOX", merchantReference: "sub-merchant-reference-1", amount: new Prisma.Decimal(100) };
  const job = { id: "job-1", status: "PAYMENT_PENDING", attemptCount: 0, operationId: input.operationId };
  const invoice = { id: "inv-id", contractId: "contract-id", billingCycleId: "cycle-id", status: "ISSUED", total: attempt.amount, contract: { status: "ACTIVE", paymentAuthority: authority, cancellationScheduledAt: null }, billingCycle: { cycleNumber: 2, status: "PAYMENT_PENDING", billingDate: new Date(0), renewalJob: job }, payment: { status: "PROVIDER_PENDING", publicReference: input.paymentReference, attempts: [attempt] } };
  const db: any = {
    subscriptionInvoice: { findUnique: vi.fn(async () => invoice) },
    subscriptionRenewalJob: { updateMany: vi.fn(async ({ where, data }) => {
      if (where.status !== job.status || (where.attemptCount !== undefined && where.attemptCount !== job.attemptCount)) return { count: 0 };
      Object.assign(job, data); return { count: 1 };
    }) },
    paymentAttempt: { updateMany: vi.fn(async ({ data }) => { Object.assign(attempt, data); return { count: 1 }; }) },
    subscriptionReconciliationCase: { upsert: vi.fn() },
  };
  db.$transaction = async (fn: (tx: any) => any) => fn(db);
  return { db, invoice, attempt, job };
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
  mocks.approve.mockResolvedValue(undefined);
  mocks.scope.mockResolvedValue({ approved: true, readAvailable: true, version: 3, excludedCapabilities: [] });
  mocks.activate.mockResolvedValue({ publicCheckoutExposed: true, launchScopeVersion: 3, runtime: "test" });
  mocks.charge.mockResolvedValue({ status: "PENDING", safeEvidence: { reason: "RECURRING_VERIFICATION_REQUIRED" } });
});
afterEach(() => vi.unstubAllEnvs());
describe("platform-scheduled Paystack renewal", () => {
  it("permits only one provider request even if the same operation races", async () => {
    const { db, job } = fixture();
    const provider = createPaystackRecurringProvider(db);
    const results = await Promise.allSettled([provider.chargeBillingCycle(input), provider.chargeBillingCycle(input)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(mocks.charge).toHaveBeenCalledTimes(1);
    expect(mocks.charge).toHaveBeenCalledWith(expect.objectContaining({ email: token.email, amountCents: 10000, expectedEnvironment: "SANDBOX", reference: "sub-merchant-reference-1" }), expect.anything());
    expect(job.attemptCount).toBe(1);
  });
  it("records an ambiguous debit and refuses to submit it again", async () => {
    const { db, job } = fixture();
    mocks.charge.mockRejectedValueOnce(Error("timeout"));
    const provider = createPaystackRecurringProvider(db);
    expect(await provider.chargeBillingCycle(input)).toMatchObject({ status: "UNKNOWN" });
    expect(job.status).toBe("RECONCILIATION_REQUIRED");
    expect(db.subscriptionReconciliationCase.upsert).toHaveBeenCalledOnce();
    await expect(provider.chargeBillingCycle(input)).rejects.toThrow();
    expect(mocks.charge).toHaveBeenCalledOnce();
  });
  it("rejects excluded scope or scheduled cancellation before contacting Paystack", async () => {
    const { db, invoice } = fixture();
    const provider = createPaystackRecurringProvider(db);
    mocks.scope.mockResolvedValueOnce({ approved: true, readAvailable: true, version: 3, excludedCapabilities: ["SUBSCRIPTIONS"] });
    await expect(provider.chargeBillingCycle(input)).rejects.toThrow();
    invoice.contract.status = "CANCELLATION_SCHEDULED";
    await expect(provider.chargeBillingCycle(input)).rejects.toThrow();
    expect(mocks.charge).not.toHaveBeenCalled();
  });
});
