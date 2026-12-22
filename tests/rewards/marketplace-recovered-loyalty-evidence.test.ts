import { Prisma } from "@prisma/client";
import { assertMarketplaceDigitalReceipt, marketplaceDigitalReceiptInclude } from "@/lib/marketplace-checkout/payment-funding";
import { describe, expect, it, vi } from "vitest";
import { hasRecoveredDownstreamReceipt, hasVerifiedRecoveryReceiptForNotification, matchesSubscriptionVerifyFundingReceipt, matchesRecoveredMarketplaceReceipt, matchesRecoveredParcelReceipt } from "@/lib/payments/verified-parcel-receipt";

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

describe("marketplace fulfillment and settlement funding", () => {
  const funding = () => ({
    ...receipt, purpose: "ORDER",
    marketplaceOrderId: null,
    successWebhookEvent: null,
  });
  it("accepts an exact immutable Verify receipt before order creation and afterward", () => {
    expect(() => assertMarketplaceDigitalReceipt(funding(), "100.00")).not.toThrow();
    expect(() => assertMarketplaceDigitalReceipt({ ...funding(), marketplaceOrderId: "marketplace" }, "100.00")).not.toThrow();
    expect(marketplaceDigitalReceiptInclude.statusHistory.where?.reasonCode).toBe("PAYSTACK_VERIFY_API_CONFIRMED");
    expect(marketplaceDigitalReceiptInclude.successLedgerJournal.include.reversalJournal.select.id).toBe(true);
  });
  it.each([
    { statusHistory: [] },
    { marketplaceCheckoutId: null },
    { purpose: "SUBSCRIPTION" },
    { reconciliationStatus: "REQUIRED" },
    { successWebhookEventId: "unverified-event" },
    { successWebhookEvent: { processingStatus: "UNVERIFIED" } },
    { successfulAttempt: { ...receipt.successfulAttempt, providerReference: "other-payment" } },
    { successfulAttempt: { ...receipt.successfulAttempt, amount: new Prisma.Decimal(90) } },
    { successLedgerJournal: { ...receipt.successLedgerJournal, reversalJournal: { id: "reversal" } } },
    { successLedgerJournal: { ...receipt.successLedgerJournal, reversalOfJournalId: "original" } },
    { successLedgerJournal: { ...receipt.successLedgerJournal, correlationId: "other-payment" } },
  ])("rejects incomplete or conflicting recovery funding: %j", patch => {
    expect(() => assertMarketplaceDigitalReceipt({ ...funding(), ...patch }, "100.00")).toThrow();
  });
  it("never treats sandbox as production funding, but accepts an isolated QA receipt", () => {
    vi.stubEnv("KT_DATABASE_CLASSIFICATION", "production");
    try {
      const sandboxAttempt = { ...receipt.successfulAttempt, providerEnvironment: "SANDBOX" };
      expect(() => assertMarketplaceDigitalReceipt({ ...funding(), successfulAttempt: sandboxAttempt }, "100.00")).toThrow();
      const isolated = {
        ...funding(), isQaAcceptance: true, qaAcceptanceRunId: "qa-run", successfulAttempt: sandboxAttempt,
        successLedgerJournal: { ...receipt.successLedgerJournal, entries: receipt.successLedgerJournal.entries.map(entry => ({
          ...entry, account: { ...entry.account, code: entry.direction === "CREDIT"
            ? "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR" : "PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR" },
        })) },
      };
      expect(() => assertMarketplaceDigitalReceipt(isolated, "100.00")).not.toThrow();
      expect(() => assertMarketplaceDigitalReceipt({ ...isolated, qaAcceptanceRunId: null }, "100.00")).toThrow();
      expect(() => assertMarketplaceDigitalReceipt({ ...isolated, successLedgerJournal: receipt.successLedgerJournal }, "100.00")).toThrow();
    } finally { vi.unstubAllEnvs(); }
  });
  it("blocks reversed wallet or signed webhook funding independently of Verify recovery", () => {
    const signed = { ...funding(), successWebhookEventId: "event", successWebhookEvent: { id: "event", paymentId: receipt.id, attemptId: "attempt", ledgerJournalId: "journal", provider: "PAYSTACK", environment: "PRODUCTION", merchantReference: "merchant", normalizedStatus: "COMPLETE", sourceAddressVerified: true, processingStatus: "APPLIED", signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true } };
    expect(() => assertMarketplaceDigitalReceipt(signed, "100.00")).not.toThrow();
    expect(() => assertMarketplaceDigitalReceipt({ ...signed, successLedgerJournal: { ...signed.successLedgerJournal, reversalJournal: { id: "rev" } } }, "100.00")).toThrow(/reversed/);
    const manual = { ...funding(), provider: "MANUAL", successLedgerJournal: { ...receipt.successLedgerJournal, type: "ACCOUNT_TRANSFER",
      entries: [{ ...receipt.successLedgerJournal.entries[0], account: { code: "CUSTOMER-AVAILABLE", purpose: "CUSTOMER_WALLET_AVAILABLE", category: "LIABILITY" } }, receipt.successLedgerJournal.entries[1]] },
    };
    expect(() => assertMarketplaceDigitalReceipt(manual, "100.00")).not.toThrow();
    expect(() => assertMarketplaceDigitalReceipt({ ...manual, successLedgerJournal: { ...manual.successLedgerJournal, reversalJournal: { id: "rev" } } }, "100.00")).toThrow(/reversed/);
  });
});

describe("subscription Verify recovery subject and authorization", () => {
  const invoice = { ...receipt, subjectType: "SUBSCRIPTION_INVOICE", purpose: "ORDER", userId: "payer", subscriptionInvoiceId: "invoice", marketplaceCheckoutId: null, marketplaceOrderId: null };
  it("recognizes both initial and renewal writer purpose ORDER, and excludes unrelated payment purposes", async () => {
    const findUnique = vi.fn().mockResolvedValue(invoice);
    const tx = { payment: { findUnique } } as unknown as Prisma.TransactionClient;
    expect(await hasRecoveredDownstreamReceipt(tx, invoice.id, "SUBSCRIPTION_INVOICE")).toBe(true);
    expect(matchesSubscriptionVerifyFundingReceipt(invoice)).toBe(true);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, purpose: "SUBSCRIPTION" })).toBe(true);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, purpose: "AD_PURCHASE" })).toBe(false);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, marketplaceCheckoutId: "checkout" })).toBe(false);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, userId: null })).toBe(false);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, statusHistory: [] })).toBe(false);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, successWebhookEventId: "event" })).toBe(false);
    expect(matchesSubscriptionVerifyFundingReceipt({ ...invoice, isQaAcceptance: true, qaAcceptanceRunId: "qa" })).toBe(false);
  });
});
