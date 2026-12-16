import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrderStatus } from "@/types/db";

const mocks = vi.hoisted(() => ({
  orderFindMany: vi.fn(),
  orderFindUnique: vi.fn(),
  webhookCount: vi.fn(),
  webhookUpdateMany: vi.fn(),
  webhookFindUnique: vi.fn(),
  webhookFindMany: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
  recoverPending: vi.fn(),
  readiness: vi.fn(),
  transition: vi.fn(),
  revokeOffers: vi.fn(),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    order: { findMany: mocks.orderFindMany, findUnique: mocks.orderFindUnique },
    systemSetting: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn().mockResolvedValue({}) },
    paymentWebhookEvent: {
      count: mocks.webhookCount,
      updateMany: mocks.webhookUpdateMany,
      findUnique: mocks.webhookFindUnique,
      findMany: mocks.webhookFindMany,
    },
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/lib/services/paystack-verify-recovery.service", () => ({
  recoverPendingPaystackPaymentForPaymentId: mocks.recoverPending,
}));

vi.mock("@/lib/services/courier-payment-readiness.service", () => ({
  getCourierPaymentReadiness: mocks.readiness,
}));

vi.mock("@/lib/services/order-status.service", () => ({
  transitionOrderStatusInTx: mocks.transition,
}));

vi.mock("@/lib/orders/parcel-cancellation-coordinator.service", () => ({
  revokePendingDispatchOffersInTx: mocks.revokeOffers.mockResolvedValue({}),
  cancelUncollectedCodObligationInTx: vi.fn().mockResolvedValue({}),
  cancellationRequestHash: vi.fn(() => "hash"),
  upsertParcelCancellationResolutionInTx: vi.fn().mockResolvedValue({}),
}));

import { assertParcelDispatchFundingInTx } from "@/lib/services/dispatch-assignment.service";
import { expireUnpaidCourierOrdersBatch } from "@/lib/services/parcel-unpaid-expiry.service";
import {
  claimPaystackWebhookEventsBatch,
  processClaimedPaystackWebhookEvent,
} from "@/lib/services/paystack-webhook-application.service";

describe("P1-05..P1-07 unpaid expiry deferral, webhook sandbox safety, and uniform dispatch gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defers expiry instead of cancelling when REQUIRES_ACTION QA/SANDBOX verification was SKIPPED on worker", async () => {
    const now = new Date("2026-12-02T12:00:00Z");
    const pastDue = new Date("2026-12-02T11:00:00Z");
    const futureAttemptExpiry = new Date("2026-12-02T13:00:00Z");

    mocks.orderFindMany.mockResolvedValueOnce([
      {
        id: "ord_qa_1",
        orderNumber: "KT-QA-001",
        paymentDueAt: pastDue,
        payments: [
          {
            id: "pay_qa_1",
            status: "REQUIRES_ACTION",
            reconciliationStatus: "CLEAR",
            attempts: [{ id: "att_qa_1", status: "REQUIRES_ACTION", expiresAt: futureAttemptExpiry }],
          },
        ],
      },
    ]);
    mocks.recoverPending.mockResolvedValueOnce({ recovered: false, outcome: "SKIPPED" });

    const txMock = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      order: { findUnique: mocks.orderFindUnique },
      paymentWebhookEvent: { count: mocks.webhookCount },
    };
    mocks.transaction.mockImplementationOnce(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock));
    mocks.orderFindUnique.mockResolvedValueOnce({
      id: "ord_qa_1",
      orderNumber: "KT-QA-001",
      customerId: "cust_qa_1",
      status: OrderStatus.PENDING,
      isQaAcceptance: true,
      paymentDueAt: pastDue,
      custodyEstablishedAt: null,
      marketplaceStoreOrderBridge: null,
      parcelCancellationResolution: null,
      assignments: [],
      cashOnDelivery: null,
      payments: [
        {
          id: "pay_qa_1",
          status: "REQUIRES_ACTION",
          reconciliationStatus: "CLEAR",
          successLedgerJournalId: null,
          isQaAcceptance: true,
          metadata: null,
          attempts: [
            {
              id: "att_qa_1",
              status: "REQUIRES_ACTION",
              expiresAt: futureAttemptExpiry,
              merchantReference: "kt:payment:pay_qa_1:att:1",
              providerEnvironment: "SANDBOX",
            },
          ],
        },
      ],
    });
    mocks.readiness.mockResolvedValueOnce({
      status: "PAYMENT_REQUIRED",
      dispatchEligible: false,
      paymentReference: "pay_qa_1",
      amount: "125.00",
    });
    mocks.webhookCount.mockResolvedValueOnce(0);

    const res = await expireUnpaidCourierOrdersBatch({ mode: "APPLY", batchSize: 10, now });
    expect(res.itemsRetried).toBe(1);
    expect(res.itemsCompleted).toBe(0);
    expect(mocks.revokeOffers).not.toHaveBeenCalled();
    expect(mocks.transition).not.toHaveBeenCalled();
  });

  it("defers expiry when SKIPPED recovery has an unapplied pending webhook event in inbox", async () => {
    const now = new Date("2026-12-02T12:00:00Z");
    const pastDue = new Date("2026-12-02T11:00:00Z");

    mocks.orderFindMany.mockResolvedValueOnce([
      {
        id: "ord_wh_1",
        orderNumber: "KT-WH-001",
        paymentDueAt: pastDue,
        payments: [
          {
            id: "pay_wh_1",
            status: "REQUIRES_ACTION",
            reconciliationStatus: "CLEAR",
            attempts: [{ id: "att_wh_1", status: "REQUIRES_ACTION", expiresAt: pastDue }],
          },
        ],
      },
    ]);
    mocks.recoverPending.mockResolvedValueOnce({ recovered: false, outcome: "SKIPPED" });

    const txMock = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      order: { findUnique: mocks.orderFindUnique },
      paymentWebhookEvent: { count: mocks.webhookCount },
    };
    mocks.transaction.mockImplementationOnce(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock));
    mocks.orderFindUnique.mockResolvedValueOnce({
      id: "ord_wh_1",
      orderNumber: "KT-WH-001",
      customerId: "cust_1",
      status: OrderStatus.PENDING,
      isQaAcceptance: false,
      paymentDueAt: pastDue,
      custodyEstablishedAt: null,
      marketplaceStoreOrderBridge: null,
      parcelCancellationResolution: null,
      assignments: [],
      cashOnDelivery: null,
      payments: [
        {
          id: "pay_wh_1",
          status: "REQUIRES_ACTION",
          reconciliationStatus: "CLEAR",
          successLedgerJournalId: null,
          isQaAcceptance: false,
          metadata: null,
          attempts: [
            {
              id: "att_wh_1",
              status: "REQUIRES_ACTION",
              expiresAt: pastDue,
              merchantReference: "kt:payment:pay_wh_1:att:1",
              providerEnvironment: "PRODUCTION",
            },
          ],
        },
      ],
    });
    mocks.readiness.mockResolvedValueOnce({
      status: "PAYMENT_REQUIRED",
      dispatchEligible: false,
      paymentReference: "pay_wh_1",
      amount: "125.00",
    });
    mocks.webhookCount.mockResolvedValueOnce(1);

    const res = await expireUnpaidCourierOrdersBatch({ mode: "APPLY", batchSize: 10, now });
    expect(res.itemsRetried).toBe(1);
    expect(res.itemsCompleted).toBe(0);
    expect(mocks.revokeOffers).not.toHaveBeenCalled();
    expect(mocks.transition).not.toHaveBeenCalled();
  });

  it("includes environment and signatureVerified when claiming webhooks and skips SANDBOX claims on workers without sandbox secrets", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KT_RUNTIME_ENV", "production");
    vi.stubEnv("PAYSTACK_MODE", "live");
    vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_live_" + "a".repeat(24));
    vi.stubEnv("PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED", "false");
    vi.stubEnv("PAYSTACK_ACCEPTANCE_SANDBOX_SECRET_KEY", "");

    const txClient = {
      $queryRaw: vi.fn().mockResolvedValueOnce([{ id: "evt_1" }]),
      paymentWebhookEvent: {
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }),
        findMany: vi.fn().mockResolvedValueOnce([
          {
            id: "evt_1",
            publicReference: "pwh_1",
            provider: "PAYSTACK",
            environment: "PRODUCTION",
            signatureVerified: true,
            processingStatus: "PROCESSING",
            eventFingerprint: "fp_1",
            safePayloadSnapshot: {},
            attemptCount: 1,
          },
        ]),
      },
    };
    mocks.transaction.mockImplementationOnce(async (cb: (tx: typeof txClient) => Promise<unknown>) => cb(txClient));

    const claimed = await claimPaystackWebhookEventsBatch({
      batchSize: 10,
      excludeUnconfiguredSandbox: true,
    });
    expect(claimed).toHaveLength(1);
    expect((claimed[0] as { environment?: string; signatureVerified?: boolean }).environment).toBe("PRODUCTION");
    expect((claimed[0] as { environment?: string; signatureVerified?: boolean }).signatureVerified).toBe(true);
    const selectArg = txClient.paymentWebhookEvent.findMany.mock.calls[0]?.[0]?.select;
    expect(selectArg).toMatchObject({ environment: true, signatureVerified: true });

    const sqlJoined = (txClient.$queryRaw.mock.calls[0]?.[0] as { strings?: string[] })?.strings?.join(" ") ?? "";
    expect(sqlJoined).toContain("SANDBOX");
  });

  it("defers a claimed SANDBOX webhook event without burning attemptCount to RECONCILIATION_REQUIRED when sandbox keys are absent", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYSTACK_MODE", "live");
    vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_live_" + "a".repeat(24));
    vi.stubEnv("PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED", "false");
    vi.stubEnv("PAYSTACK_ACCEPTANCE_SANDBOX_SECRET_KEY", "");

    mocks.webhookUpdateMany.mockResolvedValue({ count: 1 });

    const result = await processClaimedPaystackWebhookEvent({
      id: "evt_sandbox_1",
      publicReference: "pwh_sandbox_1",
      provider: "PAYSTACK",
      environment: "SANDBOX",
      signatureVerified: true,
      processingStatus: "PROCESSING",
      eventFingerprint: "fp_sandbox_1",
      safePayloadSnapshot: { event: "charge.success", data: { reference: "ref_1", id: 123, amount: 10000, currency: "ZAR", status: "success" } },
      attemptCount: 10,
      leaseToken: "lease_1",
    } as never);

    expect(result.outcome).toBe("DEFERRED_MISSING_SANDBOX_CREDENTIALS");
    expect(mocks.webhookUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          processingStatus: "RECEIVED",
          attemptCount: 9,
          leaseToken: null,
        }),
      }),
    );
  });

  it("enforces getCourierPaymentReadiness funding gate across all DeliveryTypes, never exempting SAME_DAY or SCHEDULED", async () => {
    for (const deliveryType of ["PARCEL_DOCUMENT", "SAME_DAY", "SCHEDULED", "BUSINESS"] as const) {
      mocks.readiness.mockResolvedValueOnce({
        dispatchEligible: false,
        status: "PAYMENT_REQUIRED",
      });
      await expect(
        assertParcelDispatchFundingInTx({} as never, { id: `ord_${deliveryType}`, deliveryType }),
      ).rejects.toMatchObject({ code: expect.any(String) });
    }
    expect(mocks.readiness).toHaveBeenCalledTimes(4);
  });
});
