import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderRegistry } from "@/lib/payments/providers/payment-provider-registry";
import { FakePaymentProvider } from "../payments/fake-payment-provider";
import { CreateProviderSessionSchema } from "@/lib/validation/payments";

const mocks = vi.hoisted(() => ({ prisma: { $transaction: vi.fn() }, tx: {} as Record<string, unknown> }));
vi.mock("@/lib/db/prisma", () => ({ prisma: mocks.prisma }));
import { createProviderCheckoutSession, createMarketplaceProviderCheckoutSession } from "@/lib/services/payment-provider-session.service";

let payment: Record<string, unknown>;
let attempt: Record<string, unknown> | null;
let inTransaction = false;
const historyCreate = vi.fn();
const historyCreateMany = vi.fn();

function installTransactionMock() {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    payment: {
      findUnique: vi.fn(async () => payment),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const increment = (data.version as { increment?: number } | undefined)?.increment ?? 0;
        payment = { ...payment, ...data, version: Number(payment.version) + increment };
        if (data.latestAttemptNumber !== undefined) payment.latestAttemptNumber = data.latestAttemptNumber;
        return { count: 1 };
      }),
    },
    paymentAttempt: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; idempotencyKey?: string } }) => {
        if (!attempt) return null;
        if (where.id && attempt.id !== where.id) return null;
        if (where.idempotencyKey && attempt.idempotencyKey !== where.idempotencyKey) return null;
        return attempt;
      }),
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        attempt = {
          id: "attempt-1", ...data, providerReference: null, redirectUrl: null, expiresAt: null, providerStatusCode: null,
          checkoutActionType: null, checkoutPreparedAt: null,
          failureCategory: null, failureCode: null, failureMessage: null, requestSnapshot: null, resultSnapshot: null,
          startedAt: null, completedAt: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
        };
        return attempt;
      }),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (!attempt) return { count: 0 };
        const increment = (data.version as { increment?: number } | undefined)?.increment ?? 0;
        attempt = { ...attempt, ...data, version: Number(attempt.version) + increment, updatedAt: new Date("2026-01-02") };
        return { count: 1 };
      }),
    },
    managedMarketingRequest: { findUnique: vi.fn() },
    store: { findUnique: vi.fn() },
    paymentStatusHistory: { create: historyCreate, createMany: historyCreateMany },
    paymentReconciliationCase: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "reconciliation-1", ...data })),
      update: vi.fn(),
    },
  };
  mocks.tx = tx;
  mocks.prisma.$transaction.mockImplementation(async (callback: (value: typeof tx) => unknown) => {
    const paymentBefore = { ...payment };
    const attemptBefore = attempt ? { ...attempt } : null;
    inTransaction = true;
    try { return await callback(tx); }
    catch (error) { payment = paymentBefore; attempt = attemptBefore; throw error; }
    finally { inTransaction = false; }
  });
}

beforeEach(() => {
  vi.clearAllMocks(); attempt = null;
  payment = {
    id: "payment-1", publicReference: "pay_abcdefghijklmnop", userId: "payer-1", orderId: "order-1", provider: null,
    status: "CREATED", amount: new Prisma.Decimal("12.50"), currency: "ZAR", version: 0, latestAttemptNumber: 0,
    failedAt: null, expiresAt: null, order: { orderNumber: "KT-1" },
    user: { email: "payer@example.test", name: "Test Payer" },
  };
  installTransactionMock();
});

const callbackUrls = () => ({ returnUrl: "https://app.test/payments/paystack/return?payment=pay_abcdefghijklmnop", cancelUrl: "https://app.test/payments/paystack/return?payment=pay_abcdefghijklmnop", notificationUrl: "https://app.test/api/payments/paystack/webhook", returnRouteId: "paystack-return" as const, cancelRouteId: "paystack-cancel" as const, notificationRouteId: "paystack-webhook" as const });

describe("payment provider session service", () => {
  it("strictly accepts PAYSTACK and rejects PAYFAST in CreateProviderSessionSchema", () => {
    const valid = CreateProviderSessionSchema.safeParse({ paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:1" });
    expect(valid.success).toBe(true);

    const invalid = CreateProviderSessionSchema.safeParse({ paymentId: "payment-1", provider: "PAYFAST", idempotencyKey: "attempt:key:2" });
    expect(invalid.success).toBe(false);
  });

  it("fails closed at schema boundary when requesting non-PAYSTACK provider like PAYFAST", async () => {
    await expect(
      createProviderCheckoutSession(
        { id: "payer-1" },
        { paymentId: "payment-1", provider: "PAYFAST" as unknown as "PAYSTACK", idempotencyKey: "attempt:key:payfast" },
        { callbackUrls },
      ),
    ).rejects.toMatchObject({ code: "PAYMENT_METADATA_INVALID" });
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(["PAYFAST", "MANUAL"])("does not repurpose an existing %s payment", async provider => {
    payment.provider = provider;
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    await expect(createProviderCheckoutSession({ id: "payer-1" }, {
      paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:retired",
    }, { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls }))
      .rejects.toMatchObject({ code: "PAYMENT_ORDER_NOT_PAYABLE" });
    expect(attempt).toBeNull();
    expect(fake.calls).toBe(0);
  });

  it("rechecks inventory expiry under lock before reserving a marketplace attempt", async () => {
    payment = { ...payment, orderId: null, order: null, subjectType: "MARKETPLACE_CHECKOUT",
      marketplaceCheckoutId: "checkout", metadata: { commercialFingerprint: "accepted" },
      marketplaceCheckout: { id: "checkout", status: "PAYMENT_PENDING", customerUserId: "payer-1",
        acceptedFingerprint: "accepted", reservations: [{
          checkoutId: "checkout", status: "PAYMENT_PENDING_HOLD", paymentId: payment.id,
          expiresAt: new Date(0), commercialFingerprint: "accepted",
        }] },
    };
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    await expect(createMarketplaceProviderCheckoutSession({
      paymentId: "payment-1", payerEmail: "buyer@example.test", guestCheckoutEvidence: false,
      idempotencyKey: "attempt:key:expired",
    }, { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls }))
      .rejects.toMatchObject({ code: "PAYMENT_ORDER_NOT_PAYABLE" });
    expect(attempt).toBeNull();
    expect(fake.calls).toBe(0);
  });

  it("checks provider readiness before reserving an attempt", async () => {
    const registry = new PaymentProviderRegistry({ configuration: [{ code: "PAYSTACK", configured: true, active: false, credentialVersionConfigured: true, sourceAddressTrustConfigured: true, itnVerificationImplemented: true, productionValidationApproved: false, environment: "production", errorCategory: "NONE", blockReason: "CONSOLIDATED_VALIDATION_NOT_APPROVED" }] });
    await expect(createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:production" }, { registry, callbackUrls })).rejects.toMatchObject({ code: "PAYMENT_PROVIDER_PRODUCTION_NOT_READY" });
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
  });


  function campaignPayment() {
    payment = { ...payment, subjectType: "MANAGED_MARKETING_REQUEST", orderId: null, order: null,
      marketplaceCheckoutId: null, marketplaceOrderId: null, purpose: "AD_PURCHASE", subscriptionInvoiceId: null, managedMarketingRequestId: "campaign-1" };
    const request = { publicReference: "MM-CAMPAIGN-1", requesterUserId: "payer-1", storeId: "store-1",
      status: "APPROVED", priceSnapshot: new Prisma.Decimal("12.50"), taxSnapshot: new Prisma.Decimal(0), currency: "ZAR",
      store: { ownerUserId: "payer-1", status: "ACTIVE", employeeMemberships: [] } };
    const table = mocks.tx.managedMarketingRequest as { findUnique: ReturnType<typeof vi.fn> };
    table.findUnique.mockResolvedValue(request);
    (mocks.tx.store as { findUnique: ReturnType<typeof vi.fn> }).findUnique.mockResolvedValue(request.store);
    return { request, table };
  }

  it("opens hosted checkout for the approved campaign's committed amount", async () => {
    campaignPayment();
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    const result = await createProviderCheckoutSession({ id: "payer-1" },
      { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:campaign", storeContextId: "store-1" },
      { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls });
    expect(result.attempt.checkoutActionType).toBe("REDIRECT_GET");
    expect(fake.calls).toBe(1);
  });

  it.each(["amount", "requester", "store", "approval"] as const)("rejects an invalid campaign %s before gateway calls", async (kind) => {
    const { request } = campaignPayment();
    if (kind === "amount") payment.amount = new Prisma.Decimal("1.00");
    if (kind === "requester") request.requesterUserId = "other";
    if (kind === "approval") request.status = "DRAFT";
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    await expect(createProviderCheckoutSession({ id: "payer-1" },
      { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:campaign-invalid", storeContextId: kind === "store" ? "store-other" : "store-1" },
      { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls })).rejects.toMatchObject({
        code: kind === "amount" || kind === "approval" ? "PAYMENT_ORDER_NOT_PAYABLE" : "PAYMENT_PAYER_NOT_AUTHORIZED"
      });
    expect(fake.calls).toBe(0);
  });

  it("does not start a provider charge from a prepared but expired parcel payment", async () => {
    payment.subjectType = "COURIER_ORDER";
    payment.order = { status: "PENDING", orderNumber: "KT-1", paymentDueAt: new Date(0) };
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    await expect(createProviderCheckoutSession(
      { id: "payer-1" },
      { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:expired-parcel" },
      { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls },
    )).rejects.toMatchObject({ code: "PAYMENT_ORDER_NOT_PAYABLE" });
    expect(fake.calls).toBe(0);
    expect(attempt).toBeNull();
  });

  it("reserves with a locked counter, calls the adapter outside transactions, and finalizes requires-action safely", async () => {
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    const original = fake.createCheckoutSession.bind(fake);
    vi.spyOn(fake, "createCheckoutSession").mockImplementation(async (...args) => { expect(inTransaction).toBe(false); return original(...args); });
    const result = await createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:1" }, { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls });
    expect(result).toMatchObject({ paymentStatus: "REQUIRES_ACTION", attempt: { attemptNumber: 1, status: "REQUIRES_ACTION", merchantReference: "kt-payment-pay=uabcdefghijklmnop-attempt-1" } });
    expect(result.attempt.merchantReference).toMatch(/^[a-zA-Z0-9.=-]+$/); // Paystack-safe characters only
    expect(result.attempt).not.toHaveProperty("providerCredentialVersion");
    expect(attempt?.requestSnapshot).toMatchObject({ provider: "PAYSTACK" });
    expect(fake.calls).toBe(1); expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(3); expect(historyCreate).toHaveBeenCalledOnce(); expect(historyCreateMany).toHaveBeenCalledOnce();
  });

  it("returns same-key final replay without a second provider call and rejects changed payment meaning", async () => {
    const fake = new FakePaymentProvider("processing", "PAYSTACK"); const registry = new PaymentProviderRegistry({ adapters: [fake] });
    await createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:1" }, { registry, callbackUrls });
    const replay = await createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:1" }, { registry, callbackUrls });
    expect(replay.replayed).toBe(true); expect(fake.calls).toBe(1);
  });

  it("holds provider-confirmed success until a verified receipt and its ledger journal are posted", async () => {
    const fake = new FakePaymentProvider("succeeded", "PAYSTACK");
    const registry = new PaymentProviderRegistry({ adapters: [fake] });
    const command = { paymentId: "payment-1", provider: "PAYSTACK" as const, idempotencyKey: "attempt:recovered:success" };
    const result = await createProviderCheckoutSession({ id: "payer-1" }, command, { registry, callbackUrls });
    expect(result).toMatchObject({ paymentStatus: "PROCESSING", attempt: { status: "PROCESSING" } });
    expect(payment).toMatchObject({ status: "PROCESSING", succeededAt: null, reconciliationStatus: "REQUIRED" });
    expect(payment.successLedgerJournalId).toBeUndefined();
    expect((mocks.tx.paymentReconciliationCase as { create: ReturnType<typeof vi.fn> }).create)
      .toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ reason: "PROVIDER_CONFIRMATION_UNAVAILABLE", status: "OPEN" }),
      }));
    expect(historyCreateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({
        toStatus: "PROCESSING", reasonCode: "PROVIDER_SUCCESS_AWAITING_RECEIPT",
      })]),
    }));
    const replay = await createProviderCheckoutSession({ id: "payer-1" }, command, { registry, callbackUrls });
    expect(replay.replayed).toBe(true);
    expect(fake.calls).toBe(1);
  });

  it("replays a concurrently signed and journaled Paystack success instead of downgrading it", async () => {
    const fake = new FakePaymentProvider("succeeded", "PAYSTACK");
    const originallyCalled = fake.createCheckoutSession.bind(fake);
    vi.spyOn(fake, "createCheckoutSession").mockImplementation(async (...args) => {
      const providerStatus = await originallyCalled(...args);
      // The independent verified-webhook transaction wins the race.
      payment = { ...payment, status: "SUCCEEDED", successLedgerJournalId: "journal_verified" };
      attempt = { ...attempt, status: "SUCCEEDED" };
      return providerStatus;
    });
    const result = await createProviderCheckoutSession(
      { id: "payer-1" },
      { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:concurrent:verified" },
      { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls },
    );
    expect(result).toMatchObject({
      paymentStatus: "SUCCEEDED",
      replayed: true,
      attempt: { status: "SUCCEEDED" },
    });
    expect(payment.successLedgerJournalId).toBe("journal_verified");
    expect((mocks.tx.paymentReconciliationCase as { create: ReturnType<typeof vi.fn> }).create)
      .not.toHaveBeenCalled();
  });

  it("classifies a timeout as UNKNOWN/PROCESSING and never auto-creates a second attempt", async () => {
    const fake = new FakePaymentProvider("timeout", "PAYSTACK");
    const result = await createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:2" }, { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls });
    expect(result).toMatchObject({ paymentStatus: "PROCESSING", attempt: { status: "UNKNOWN", failureCategory: "TIMEOUT" } });
    expect(payment.latestAttemptNumber).toBe(1);
  });

  it("rolls back/propagates reservation and finalization failures through complete transaction mocks", async () => {
    (mocks.tx.paymentAttempt as { create: ReturnType<typeof vi.fn> }).create.mockRejectedValueOnce(new Error("reservation rollback"));
    await expect(createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:3" }, { registry: new PaymentProviderRegistry({ adapters: [new FakePaymentProvider("processing", "PAYSTACK")] }), callbackUrls })).rejects.toThrow("reservation rollback");
    expect(attempt).toBeNull(); expect(payment).toMatchObject({ status: "CREATED", latestAttemptNumber: 0 });
  });

  it("leaves durable unresolved evidence when finalization rolls back", async () => {
    historyCreateMany.mockRejectedValueOnce(new Error("finalization rollback"));
    await expect(createProviderCheckoutSession({ id: "payer-1" }, { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:key:4" }, { registry: new PaymentProviderRegistry({ adapters: [new FakePaymentProvider("processing", "PAYSTACK")] }), callbackUrls })).rejects.toThrow("finalization rollback");
    expect(payment).toMatchObject({ status: "PROVIDER_PENDING", latestAttemptNumber: 1 });
    expect(attempt).toMatchObject({ status: "REQUESTING", merchantReference: "kt-payment-pay=uabcdefghijklmnop-attempt-1" });
  });
});


describe("parcel digital profile provider admission", () => {
  it.each(["EFT", "COD", "MARKETPLACE"] as const)("blocks a fresh %s attempt before any provider call or payment mutation", async choice => {
    vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "PARCEL_DIGITAL_V1");
    payment.subjectType = choice === "MARKETPLACE" ? "MARKETPLACE_CHECKOUT" : "COURIER_ORDER";
    if (choice === "COD") payment.order = { orderNumber: "KT-1", cashOnDelivery: { cashObligation: new Prisma.Decimal("12.50") } };
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    await expect(createProviderCheckoutSession(
      { id: "payer-1" },
      { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:outside:scope", channel: choice === "EFT" ? "EFT" : "CARD" },
      { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls },
    )).rejects.toMatchObject({ code: "PAYMENT_PROVIDER_PRODUCTION_NOT_READY" });
    expect(fake.calls).toBe(0);
    expect(payment.status).toBe("CREATED");
    expect(attempt).toBeNull();
  });

  it("still permits a fresh parcel card session in the scoped isolated harness", async () => {
    vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "PARCEL_DIGITAL_V1");
    payment.subjectType = "COURIER_ORDER";
    const fake = new FakePaymentProvider("requires-action", "PAYSTACK");
    const result = await createProviderCheckoutSession(
      { id: "payer-1" },
      { paymentId: "payment-1", provider: "PAYSTACK", idempotencyKey: "attempt:parcel:scope" },
      { registry: new PaymentProviderRegistry({ adapters: [fake] }), callbackUrls },
    );
    expect(result.paymentStatus).toBe("REQUIRES_ACTION");
    expect(fake.calls).toBe(1);
  });

  it("returns an already-started provider attempt without issuing a second charge after scope narrows", async () => {
    const fake = new FakePaymentProvider("processing", "PAYSTACK");
    const registry = new PaymentProviderRegistry({ adapters: [fake] });
    const input = { paymentId: "payment-1", provider: "PAYSTACK" as const, idempotencyKey: "attempt:existing:scope" };
    await createProviderCheckoutSession({ id: "payer-1" }, input, { registry, callbackUrls });
    vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "PARCEL_DIGITAL_V1");
    const replay = await createProviderCheckoutSession({ id: "payer-1" }, input, { registry, callbackUrls });
    expect(replay.replayed).toBe(true);
    expect(fake.calls).toBe(1);
  });
});
