import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import type { PaystackClient } from "@/lib/payments/providers/paystack/paystack-client";
import {
  ingestPaystackWebhook,
  processPaystackWebhook,
  processClaimedPaystackWebhookEvent,
} from "@/lib/services/paystack-webhook-application.service";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  paymentAttempt: { findUnique: vi.fn(), update: vi.fn() },
  payment: { update: vi.fn(), findUnique: vi.fn() },
  paymentWebhookEvent: { findUnique: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
  ledgerJournal: { create: vi.fn(), findUnique: vi.fn() },
  ledgerEntry: { createMany: vi.fn() },
  order: { update: vi.fn() },
  withdrawalPayoutAttempt: { findUnique: vi.fn() },
  refundExecutionAttempt: { findFirst: vi.fn() },
  paymentDispute: { findUnique: vi.fn() },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));

const TEST_SECRET = "sk_test_environment_binding_fixture";
const LIVE_SECRET = "sk_live_environment_binding_fixture";
type Environment = "SANDBOX" | "PRODUCTION";
const inbox = new Map<string, Record<string, unknown>>();

function setAttempt(options: {
  environment?: Environment | null;
  isQaAcceptance?: boolean;
  qaAcceptanceRunId?: string | null;
  succeeded?: boolean;
} = {}) {
  const status = options.succeeded ? "SUCCEEDED" : "REQUIRES_ACTION";
  db.paymentAttempt.findUnique.mockResolvedValue({
    id: "attempt-environment-fixture",
    publicReference: "attempt-api-fixture",
    merchantReference: "merchant-environment-fixture",
    provider: "PAYSTACK",
    providerEnvironment: options.environment === undefined ? "PRODUCTION" : options.environment,
    providerCredentialVersion: "fixture-v1",
    amount: new Prisma.Decimal("179.00"),
    currency: "ZAR",
    status,
    payment: {
      id: "payment-environment-fixture",
      publicReference: "payment-api-fixture",
      amount: new Prisma.Decimal("179.00"),
      currency: "ZAR",
      status,
      isQaAcceptance: options.isQaAcceptance ?? false,
      qaAcceptanceRunId: options.qaAcceptanceRunId ?? null,
      successWebhookEventId: options.succeeded ? "earlier-verified-event" : null,
    },
  });
}

async function deliver(options: {
  environment?: Environment;
  secretKey?: string;
  domain?: string | null;
  payloadDomain?: string;
} = {}) {
  const secretKey = options.secretKey ?? LIVE_SECRET;
  const domain = options.domain === undefined ? "live" : options.domain;
  const data = {
    id: 73001,
    reference: "merchant-environment-fixture",
    amount: 17900,
    currency: "ZAR",
    status: "success",
    ...(options.payloadDomain === undefined ? {} : { domain: options.payloadDomain }),
  };
  const rawBody = JSON.stringify({ event: "charge.success", data });
  const client = {
    verifyTransaction: vi.fn().mockResolvedValue({
      ...data,
      ...(domain === null ? {} : { domain }),
    }),
  } as unknown as PaystackClient;
  return processPaystackWebhook({
    rawBody,
    signature: createHmac("sha512", secretKey).update(rawBody).digest("hex"),
    secretKey,
    environment: options.environment ?? "PRODUCTION",
    clientOverride: client,
  });
}

function expectNoPaymentEffect() {
  expect(db.$transaction).not.toHaveBeenCalled();
  expect(db.payment.update).not.toHaveBeenCalled();
  expect(db.paymentAttempt.update).not.toHaveBeenCalled();
  expect(db.ledgerJournal.create).not.toHaveBeenCalled();
  expect(db.ledgerEntry.createMany).not.toHaveBeenCalled();
  expect(db.order.update).not.toHaveBeenCalled();
}

describe("Paystack signed evidence cannot cross payment environments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KT_RUNTIME_ENV", "production");
    vi.stubEnv("KT_DATABASE_CLASSIFICATION", "production");
    vi.stubEnv("QA_ACCEPTANCE_LANE_ENABLED", "false");
    vi.stubEnv("PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED", "false");
    inbox.clear();
    db.paymentWebhookEvent.findUnique.mockImplementation(async ({ where }) =>
      inbox.get(where.eventFingerprint) ?? null,
    );
    db.paymentWebhookEvent.upsert.mockImplementation(async ({ where, create, update }) => {
      const existing = inbox.get(where.eventFingerprint);
      const value = existing
        ? { ...existing, ...update }
        : { id: `event-${inbox.size + 1}`, ...create };
      inbox.set(where.eventFingerprint, value);
      return value;
    });
    db.paymentWebhookEvent.updateMany.mockResolvedValue({ count: 1 });
    setAttempt();
  });

  it("quarantines a valid sandbox signature and matching test charge aimed at a live attempt", async () => {
    const result = await deliver({ environment: "SANDBOX", secretKey: TEST_SECRET, domain: "test" });
    expect(result.outcome).toBe("RECONCILIATION_REQUIRED");
    expect([...inbox.values()]).toEqual([
      expect.objectContaining({
        environment: "SANDBOX",
        signatureVerified: true,
        rejectionCode: "PAYSTACK_ENVIRONMENT_MISMATCH",
        merchantVerified: false,
        providerDataVerified: false,
      }),
    ]);
    expectNoPaymentEffect();
  });

  it("rejects an unmarked sandbox payment in production even when all provider evidence agrees", async () => {
    setAttempt({ environment: "SANDBOX" });
    expect((await deliver({
      environment: "SANDBOX", secretKey: TEST_SECRET, domain: "test",
    })).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it("rejects live funding for a sandbox QA run", async () => {
    setAttempt({ environment: "SANDBOX", isQaAcceptance: true, qaAcceptanceRunId: "qa-run-fixture" });
    expect((await deliver()).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it("rejects a QA marker without a linked acceptance run", async () => {
    setAttempt({ environment: "SANDBOX", isQaAcceptance: true });
    expect((await deliver({
      environment: "SANDBOX", secretKey: TEST_SECRET, domain: "test",
    })).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it.each(["test", null])("rejects a live charge with Verify domain %j", async domain => {
    expect((await deliver({ domain })).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it("rejects disagreement between a signed payload domain and provider verification", async () => {
    expect((await deliver({ payloadDomain: "test" })).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it("rejects a claimed live event verified with sandbox credentials", async () => {
    expect((await deliver({ secretKey: TEST_SECRET })).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it("does not infer the environment of an unclassified production attempt", async () => {
    setAttempt({ environment: null });
    expect((await deliver()).outcome).toBe("RECONCILIATION_REQUIRED");
    expectNoPaymentEffect();
  });

  it("preserves a legitimate live receipt replay without a second financial effect", async () => {
    setAttempt({ succeeded: true });
    expect((await deliver()).outcome).toBe("DUPLICATE");
    expectNoPaymentEffect();
  });

  it("preserves a verified replay for an explicitly isolated sandbox QA run", async () => {
    setAttempt({
      environment: "SANDBOX", isQaAcceptance: true,
      qaAcceptanceRunId: "qa-run-fixture", succeeded: true,
    });
    expect((await deliver({
      environment: "SANDBOX", secretKey: TEST_SECRET, domain: "test",
    })).outcome).toBe("DUPLICATE");
    expectNoPaymentEffect();
  });

  it("uses independent durable event identities when sandbox and live provider IDs coincide", async () => {
    const rawBody = JSON.stringify({
      event: "charge.success",
      data: { id: 73001, reference: "same-reference", status: "success", amount: 17900, currency: "ZAR" },
    });
    const ingest = (environment: Environment, secretKey: string) => ingestPaystackWebhook({
      rawBody, environment, secretKey,
      signature: createHmac("sha512", secretKey).update(rawBody).digest("hex"),
    });
    const sandbox = await ingest("SANDBOX", TEST_SECRET);
    const live = await ingest("PRODUCTION", LIVE_SECRET);
    const replay = await ingest("SANDBOX", TEST_SECRET);
    expect(sandbox.eventPublicReference).not.toBe(live.eventPublicReference);
    expect(replay.eventPublicReference).toBe(sandbox.eventPublicReference);
    expect(replay.duplicate).toBe(true);
    expect(inbox.size).toBe(2);
    expectNoPaymentEffect();
  });

  it.each(["transfer.success", "refund.processed", "charge.dispute.create"])(
    "quarantines sandbox %s before invoking a production financial handler",
    async event => {
      const result = await processClaimedPaystackWebhookEvent({
        id: "sandbox-financial-event",
        publicReference: "sandbox-financial-event-reference",
        provider: "PAYSTACK",
        environment: "SANDBOX",
        signatureVerified: true,
        processingStatus: "PROCESSING",
        eventFingerprint: "environment-worker-fixture",
        safePayloadSnapshot: {
          event, data: { id: 73001, reference: "real-reference", amount: 17900, status: "success" },
        },
        attemptCount: 1,
        leaseToken: "test-worker-lease",
      });
      expect(result.outcome).toBe("RECONCILIATION_REQUIRED");
      expect(db.paymentWebhookEvent.updateMany).toHaveBeenCalledWith({
        where: { id: "sandbox-financial-event", leaseToken: "test-worker-lease" },
        data: expect.objectContaining({
          processingStatus: "RECONCILIATION_REQUIRED",
          rejectionCode: "PAYSTACK_ENVIRONMENT_MISMATCH",
          leaseToken: null,
        }),
      });
      expect(db.withdrawalPayoutAttempt.findUnique).not.toHaveBeenCalled();
      expect(db.refundExecutionAttempt.findFirst).not.toHaveBeenCalled();
      expect(db.paymentDispute.findUnique).not.toHaveBeenCalled();
      expectNoPaymentEffect();
    },
  );
});
