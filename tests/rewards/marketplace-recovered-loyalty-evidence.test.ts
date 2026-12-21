import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { hasRecoveredDownstreamReceipt, hasVerifiedRecoveryReceiptForNotification, matchesRecoveredMarketplaceReceipt, matchesRecoveredParcelReceipt } from "@/lib/payments/verified-parcel-receipt";

const amount = new Prisma.Decimal(100);
const now = new Date();
const receipt = {
  id: "payment", publicReference: "pay_x", orderId: null, marketplaceCheckoutId: "checkout", marketplaceOrderId: "marketplace",
  subjectType: "MARKETPLACE_CHECKOUT", provider: "PAYSTACK", currency: "ZAR", status: "SUCCEEDED", amount,
  isQaAcceptance: false, qaAcceptanceRunId: null, providerConfirmedAt: now, succeededAt: now, reconciliationStatus: "RESOLVED",
  successWebhookEventId: null, successfulAttemptId: "attempt", successLedgerJournalId: "journal", metadata: { verifiedVia: "PAYSTACK_VERIFY_API" },
  successfulAttempt: { id: "attempt", paymentId: "payment", provider: "PAYSTACK", providerEnvironment: "PRODUCTION", status: "SUCCEEDED",
    providerStatusCode: "success", providerConfirmedAt: now, completedAt: now, publicReference: "att_x", merchantReference: "merchant", providerReference: "123", amount, currency: "ZAR" },
  successLedgerJournal: { id: "journal", reference: "LJ-1", type: "EXTERNAL_PAYMENT_RECEIPT", correlationId: "pay_x", sourceReference: "PAYSTACK:PAYMENT:PAY_X:COMPLETE", currency: "ZAR", totalDebits: amount, totalCredits: amount,
    metadata: { providerPaymentId: "123", provider: "PAYSTACK", paymentReference: "pay_x", attemptReference: "att_x", webhookEventReference: "verify:merchant" },
    entries: [
      { direction: "DEBIT", amount, account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
      { direction: "CREDIT", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
    ] },
  statusHistory: [{ id: "history-1", paymentId: "payment", attemptId: "attempt", reasonCode: "PAYSTACK_VERIFY_API_CONFIRMED", actorType: "PROVIDER", toStatus: "SUCCEEDED", metadata: { providerPaymentId: "123", ledgerJournalReference: "LJ-1" } }],
};
const check = (value: unknown) => matchesRecoveredMarketplaceReceipt(value as Parameters<typeof matchesRecoveredMarketplaceReceipt>[0]);
describe("marketplace verified recovery loyalty evidence", () => {
  it("recognises the exact provider recovery ledger receipt for the finalized marketplace order", () => {
    expect(check(receipt)).toBe(true);
    expect(matchesRecoveredParcelReceipt(receipt as unknown as Parameters<typeof matchesRecoveredParcelReceipt>[0])).toBe(false);
  });
  it("validates the durable notification even before marketplace finalization or after webhook backfill", async () => {
    const findUnique = vi.fn().mockResolvedValue({ ...receipt, marketplaceOrderId: null });
    const tx = { payment: { findUnique } } as unknown as Prisma.TransactionClient;
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(true);
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "fake")).toBe(false);
    findUnique.mockResolvedValue({ ...receipt, successWebhookEventId: "event" });
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(true);
    findUnique.mockResolvedValue({ ...receipt, successfulAttempt: { ...receipt.successfulAttempt, providerEnvironment: "SANDBOX" } });
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(false);
    findUnique.mockResolvedValue({ ...receipt, successLedgerJournal: { ...receipt.successLedgerJournal, totalCredits: new Prisma.Decimal(1) } });
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(false);
  });
  it("still confirms captured funds when only downstream application is held, without allowing new money effects", async () => {
    const held = { ...receipt, purpose: "ORDER", reconciliationStatus: "REQUIRED" };
    const findUnique = vi.fn().mockResolvedValue(held);
    const findMany = vi.fn().mockResolvedValue([{ reason: "APPLICATION_FAILURE_AFTER_VERIFICATION", provider: "PAYSTACK", attemptId: "attempt" }]);
    const tx = { payment: { findUnique }, paymentReconciliationCase: { findMany } } as unknown as Prisma.TransactionClient;
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(true);
    expect(await hasRecoveredDownstreamReceipt(tx, receipt.id, "MARKETPLACE_CHECKOUT")).toBe(false);
    expect(check(held)).toBe(false);
    findMany.mockResolvedValue([{ reason: "AMOUNT_MISMATCH", provider: "PAYSTACK", attemptId: "attempt" }]);
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(false);
    findMany.mockResolvedValue([]);
    expect(await hasVerifiedRecoveryReceiptForNotification(tx, receipt.id, "history-1")).toBe(false);
  });
  it("accepts strictly subject-bound recovery receipts without requiring a completed effect", async () => {
    const findUnique = vi.fn().mockResolvedValue({ ...receipt, purpose: "ORDER", marketplaceOrderId: null });
    const tx = { payment: { findUnique } } as unknown as Prisma.TransactionClient;
    expect(await hasRecoveredDownstreamReceipt(tx, receipt.id, "MARKETPLACE_CHECKOUT")).toBe(true);
    expect(await hasRecoveredDownstreamReceipt(tx, receipt.id, "SUBSCRIPTION_INVOICE")).toBe(false);
    findUnique.mockResolvedValue({ ...receipt, subjectType: "MANAGED_MARKETING_REQUEST", purpose: "AD_PURCHASE", marketplaceCheckoutId: null, marketplaceOrderId: null, managedMarketingRequestId: "campaign" });
    expect(await hasRecoveredDownstreamReceipt(tx, receipt.id, "MANAGED_MARKETING_REQUEST")).toBe(true);
    findUnique.mockResolvedValue({ ...receipt, subjectType: "MANAGED_MARKETING_REQUEST", purpose: "AD_PURCHASE", marketplaceCheckoutId: null, marketplaceOrderId: null, managedMarketingRequestId: "campaign", successWebhookEventId: "invalid-webhook" });
    expect(await hasRecoveredDownstreamReceipt(tx, receipt.id, "MANAGED_MARKETING_REQUEST")).toBe(false);
  });
  it("does not accept a marker alone, wrong binding, sandbox or previously present invalid webhook", () => {
    expect(check({ ...receipt, marketplaceOrderId: null })).toBe(false);
    expect(check({ ...receipt, orderId: "parcel" })).toBe(false);
    expect(check({ ...receipt, statusHistory: [] })).toBe(false);
    expect(check({ ...receipt, isQaAcceptance: true })).toBe(false);
    expect(check({ ...receipt, successWebhookEventId: "event" })).toBe(false);
    expect(check({ ...receipt, successfulAttempt: { ...receipt.successfulAttempt, amount: new Prisma.Decimal(90) } })).toBe(false);
  });
});
