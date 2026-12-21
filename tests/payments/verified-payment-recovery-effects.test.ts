import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { consumeVerifiedRecoveryEffect, listVerifiedRecoveryCandidates, verifiedRecoveryCandidatesWhere } from "@/lib/payments/verified-payment-recovery-effects";
import type { VerifiedPaymentEventEffects } from "@/lib/payments/verified-payment-event-processor.service";

const mocks = vi.hoisted(() => ({ proof: vi.fn(), reconcile: vi.fn() }));
vi.mock("@/lib/payments/verified-parcel-receipt", () => ({ hasRecoveredDownstreamReceipt: mocks.proof }));
vi.mock("@/lib/services/payment-reconciliation.service", () => ({ openPaymentReconciliationCaseWithinTransaction: mocks.reconcile }));

function fixture() {
  mocks.proof.mockReset().mockResolvedValue(true);
  mocks.reconcile.mockReset().mockResolvedValue({});
  const effects = {
    finalizeMarketplacePayment: vi.fn().mockResolvedValue(undefined),
    activateSubscriptionPayment: vi.fn().mockResolvedValue(undefined),
    recognizeManagedMarketingRevenue: vi.fn().mockResolvedValue(undefined),
  } satisfies VerifiedPaymentEventEffects;
  const tx = { $queryRaw: vi.fn(), payment: { findFirst: vi.fn().mockResolvedValue({ id: "p" }), update: vi.fn() } };
  const database = { payment: { findFirst: vi.fn().mockResolvedValue({ id: "p" }), findMany: vi.fn().mockResolvedValue([]) }, $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) };
  return { effects, tx, database, db: database as unknown as Parameters<typeof consumeVerifiedRecoveryEffect>[2] & Pick<Prisma.TransactionClient, "payment"> };
}

describe("authenticated verification recovery effects", () => {
  it("selects only ledger-backed production provider recovery candidates with incomplete effects", async () => {
    const { db, database } = fixture();
    await expect(listVerifiedRecoveryCandidates(db, 2, ["MARKETPLACE_CHECKOUT"])).resolves.toEqual([]);
    expect(database.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2, where: expect.objectContaining({
      provider: "PAYSTACK", status: "SUCCEEDED", reconciliationStatus: "RESOLVED", isQaAcceptance: false, successWebhookEventId: null,
      successLedgerJournalId: { not: null }, successfulAttempt: { is: { provider: "PAYSTACK", providerEnvironment: "PRODUCTION", status: "SUCCEEDED" } },
      OR: [{ subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: { not: null }, marketplaceOrderId: null }],
    }) }));
    expect(verifiedRecoveryCandidatesWhere(["COURIER_ORDER"]).OR).toEqual([]);
    await listVerifiedRecoveryCandidates(db, 0);
    expect(database.payment.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["MARKETPLACE_CHECKOUT", "finalizeMarketplacePayment", "MARKETPLACE_FINALIZED"],
    ["SUBSCRIPTION_INVOICE", "activateSubscriptionPayment", "SUBSCRIPTION_ACTIVATED"],
    ["MANAGED_MARKETING_REQUEST", "recognizeManagedMarketingRevenue", "MANAGED_MARKETING_RECOGNIZED"],
  ] as const)("dispatches %s only after canonical receipt validation", async (subjectType, effect, outcome) => {
    const { db, tx, effects } = fixture();
    await expect(consumeVerifiedRecoveryEffect({ id: "p", successfulAttemptId: "a", subjectType }, effects, db)).resolves.toBe(outcome);
    expect(mocks.proof).toHaveBeenCalledWith(tx, "p", subjectType);
    expect(effects[effect]).toHaveBeenCalledWith("p");
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("does not fulfill when recovery evidence is invalid; opens visible reconciliation", async () => {
    const { db, tx, effects } = fixture();
    mocks.proof.mockResolvedValue(false);
    await expect(consumeVerifiedRecoveryEffect({ id: "p", successfulAttemptId: "a", subjectType: "MARKETPLACE_CHECKOUT" }, effects, db)).resolves.toBe("RECONCILIATION_REQUIRED");
    expect(effects.finalizeMarketplacePayment).not.toHaveBeenCalled();
    expect(mocks.reconcile).toHaveBeenCalledWith(tx, expect.objectContaining({ paymentId: "p", reason: "APPLICATION_FAILURE_AFTER_VERIFICATION" }));
    expect(tx.payment.update).toHaveBeenCalledWith({ where: { id: "p" }, data: { reconciliationStatus: "REQUIRED" } });
  });

  it("does not falsely report a void hook as a successful activation", async () => {
    const { db, database, effects } = fixture();
    database.payment.findFirst.mockResolvedValueOnce({ id: "p" }).mockResolvedValueOnce(null as never);
    await expect(consumeVerifiedRecoveryEffect({ id: "p", successfulAttemptId: "a", subjectType: "SUBSCRIPTION_INVOICE" }, effects, db)).resolves.toBe("RECONCILIATION_REQUIRED");
  });

  it("does not overwrite a successful concurrent signed webhook or effect", async () => {
    const { db, tx, effects } = fixture();
    effects.recognizeManagedMarketingRevenue.mockRejectedValueOnce(new Error("race"));
    tx.payment.findFirst.mockResolvedValueOnce({ id: "p" }).mockResolvedValueOnce(null as never);
    await expect(consumeVerifiedRecoveryEffect({ id: "p", successfulAttemptId: "a", subjectType: "MANAGED_MARKETING_REQUEST" }, effects, db)).resolves.toBe("SKIPPED");
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
});
