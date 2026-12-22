import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { assertMarketplaceDigitalFunding } from "@/lib/marketplace-checkout/payment-funding";
import { activateDepositCashOnDeliveryWithinTransaction } from "@/lib/services/cash-on-delivery.service";
import { verifiedSplitWalletAmount } from "@/lib/payments/verified-split-wallet-receipt";

const d = (value: string) => new Prisma.Decimal(value);
function fixture() {
  const payment = {
    id: "payment-1", successfulAttemptId: "attempt", successWebhookEventId: "event", publicReference: "PAY-SPLIT", subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: "checkout-1",
    isQaAcceptance: false, successLedgerJournalId: "provider-journal",
    status: "SUCCEEDED", provider: "PAYSTACK", amount: d("60.00"), currency: "ZAR",
    metadata: { walletSplit: true, walletAmount: "40.00", walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" },
    successfulAttempt: { id: "attempt", paymentId: "payment-1", status: "SUCCEEDED", provider: "PAYSTACK", providerEnvironment: "SANDBOX", merchantReference: "merchant", currency: "ZAR", amount: d("60.00") },
    successWebhookEvent: { id: "event", paymentId: "payment-1", attemptId: "attempt", ledgerJournalId: "provider-journal", provider: "PAYSTACK", environment: "SANDBOX", merchantReference: "merchant", normalizedStatus: "COMPLETE", sourceAddressVerified: true, processingStatus: "APPLIED", signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true },
    successLedgerJournal: {
      id: "provider-journal", correlationId: "PAY-SPLIT", reversalOfJournalId: null, reversalJournal: null,
      type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", totalDebits: d("60.00"), totalCredits: d("60.00"),
      entries: [
        { direction: "DEBIT", amount: d("60.00"), account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
        { direction: "CREDIT", amount: d("60.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
      ],
    },
  };
  const journal = {
    id: "wallet-journal", type: "ACCOUNT_TRANSFER", currency: "ZAR", sourceReference: "WALLET_CONSUME:PAY-SPLIT",
    totalDebits: d("40.00"), totalCredits: d("40.00"), reversalOfJournalId: null, reversalJournal: null as null | { id: string },
    metadata: { category: "WALLET_SPEND_CONSUMPTION", fromReserved: true, subjectType: payment.subjectType, subjectId: payment.marketplaceCheckoutId, subjectReference: payment.publicReference, amount: "40.00", ownerType: "CUSTOMER", ownerId: "customer-1" },
    entries: [
      { direction: "DEBIT", amount: d("40.00"), account: { code: "CUSTOMER-1-WALLET-RESERVED-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "CUSTOMER", ownerId: "customer-1", isQaIsolated: false } } },
      { direction: "CREDIT", amount: d("40.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
    ],
  };
  const findUnique = vi.fn().mockResolvedValue(journal);
  const checkout = { id: "checkout-1", publicReference: "CHECKOUT-1", customerUserId: "customer-1", isQaAcceptance: false };
  const findCheckout = vi.fn().mockResolvedValue(checkout);
  return { payment, journal, findUnique, checkout, findCheckout, tx: { ledgerJournal: { findUnique }, marketplaceCheckout: { findUnique: findCheckout } } as never };
}
describe("verified split wallet digital funding", () => {
  it("returns verified total for finalization, and matches accepted settlement total", async () => {
    const { payment, tx, findUnique } = fixture();
    expect((await assertMarketplaceDigitalFunding(tx, payment)).toFixed(2)).toBe("100.00");
    await expect(assertMarketplaceDigitalFunding(tx, payment, "100.00")).resolves.toEqual(d("100.00"));
    await expect(assertMarketplaceDigitalFunding(tx, payment, "60.00")).rejects.toThrow();
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey: "wallet-consume:paystack:wallet-consume:PAY-SPLIT" } }));
  });
  it("recognises the exact split parcel receipt for courier earnings", async () => {
    const { payment, journal, tx } = fixture();
    const parcel = { ...payment, subjectType: "COURIER_ORDER", orderId: "order-1", marketplaceCheckoutId: null };
    journal.metadata.subjectType = parcel.subjectType; journal.metadata.subjectId = parcel.orderId;
    await expect(verifiedSplitWalletAmount(tx, parcel)).resolves.toEqual(d("40.00"));
  });
  it.each(["missing", "wrong-subject", "wrong-owner", "reversed", "wrong-destination", "qa-mismatch", "wrong-amount"])("rejects %s consumption evidence", async (defect) => {
    const { payment, journal, tx, findUnique } = fixture();
    if (defect === "missing") findUnique.mockResolvedValue(null);
    if (defect === "wrong-subject") journal.metadata.subjectId = "another-checkout";
    if (defect === "wrong-owner") journal.entries[0].account.wallet.ownerId = "another-customer";
    if (defect === "reversed") journal.reversalJournal = { id: "reversal" };
    if (defect === "wrong-destination") journal.entries[1].account.code = "OTHER-HELD-ZAR";
    if (defect === "qa-mismatch") journal.entries[0].account.wallet.isQaIsolated = true;
    if (defect === "wrong-amount") journal.totalCredits = d("39.99");
    await expect(assertMarketplaceDigitalFunding(tx, payment, "100.00")).rejects.toThrow();
  });
  it("requires the original direct-consumption receipt for a wallet-only marketplace purchase", async () => {
    const { payment, journal, tx, findUnique } = fixture();
    const amount = d("40.00");
    const full = { ...payment, provider: "MANUAL", amount, creationIdempotencyKey: "wallet-operation",
      successLedgerJournalId: journal.id, metadata: { walletSettled: true, walletAmount: "40.00", walletJournalId: journal.id,
        walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" },
      successLedgerJournal: { ...payment.successLedgerJournal, id: journal.id, type: "ACCOUNT_TRANSFER", totalDebits: amount, totalCredits: amount,
        entries: journal.entries.map(e => ({ ...e, account: { ...e.account, purpose: e.direction === "DEBIT" ? "CUSTOMER_WALLET_AVAILABLE" : "HELD" } })) },
    };
    const direct = { ...journal, idempotencyKey: "wallet-consume:wallet-operation", correlationId: payment.publicReference,
      sourceReference: "WALLET_CONSUME:CHECKOUT-1", metadata: { ...journal.metadata, operationId: "wallet-operation", fromReserved: false, subjectReference: "CHECKOUT-1" },
      entries: full.successLedgerJournal.entries };
    findUnique.mockResolvedValue(direct);
    await expect(assertMarketplaceDigitalFunding(tx, full, "40.00")).resolves.toEqual(amount);
    await expect(assertMarketplaceDigitalFunding(tx, full, "40.01")).rejects.toThrow();
    findUnique.mockResolvedValue({ ...direct, metadata: { ...direct.metadata, subjectId: "foreign-checkout" } });
    await expect(assertMarketplaceDigitalFunding(tx, full, "40.00")).rejects.toThrow(/original marketplace checkout/);
  });
  it("does not accept an unrelated external receipt for marketplace settlement", async () => {
    const { payment, tx } = fixture();
    payment.successLedgerJournal.correlationId = "another-checkout-payment";
    await expect(assertMarketplaceDigitalFunding(tx, payment, "100.00")).rejects.toThrow(/source-bound verified digital receipt/);
  });
  it("rejects a genuine split wallet receipt belonging to a different checkout customer", async () => {
    const { payment, checkout, tx } = fixture();
    checkout.customerUserId = "another-customer";
    await expect(assertMarketplaceDigitalFunding(tx, payment, "100.00")).rejects.toThrow(/original marketplace checkout/);
  });
  it("does not inflate a normal provider receipt using incidental wallet metadata", async () => {
    const { payment, tx, findUnique } = fixture();
    payment.metadata.walletSplit = false;
    await expect(assertMarketplaceDigitalFunding(tx, payment, "60.00")).resolves.toEqual(d("60.00"));
    expect(findUnique).not.toHaveBeenCalled();
  });
});

it("activates a source-bound marketplace COD split and rejects a foreign checkout", async () => {
  const { payment, findUnique, findCheckout } = fixture();
  const p = { ...payment, id: "payment-1", marketplaceOrderId: "parent-1" };
  const parent = { checkoutId: "checkout-1", paymentId: p.id };
  const update = vi.fn(args => args.data);
  const source = { id: "store-order", storeId: "store-1", publicReference: "MSO-1", marketplaceOrderId: "parent-1", marketplaceOrder: parent, groupTotal: d("200.00") };
  const tx = { ledgerJournal: { findUnique }, marketplaceCheckout: { findUnique: findCheckout }, payment: { findUnique: vi.fn().mockResolvedValue(p) },
    marketplaceStoreOrder: { findUnique: vi.fn().mockResolvedValue(source) },
    order: { findUnique: vi.fn().mockResolvedValue({ source: "STORE", storeId: "store-1", pricingSnapshot: { marketplaceStoreOrderReference: "MSO-1" }, isQaAcceptance: false }) },
    cashOnDelivery: { findUnique: vi.fn().mockResolvedValue({ id: "cod-1", policyMode: "DEPOSIT_PLUS_COD", status: "PENDING", paymentId: p.id, authoritativePayable: d("200.00"), digitalRequired: d("100.00") }), update },
  };
  const command = { orderId: "courier-1", paymentId: p.id, amount: p.amount, verifiedEventReference: "verified", marketplaceStoreOrderId: source.id };
  await expect(activateDepositCashOnDeliveryWithinTransaction(tx as never, command)).resolves.toMatchObject({ status: "READY_FOR_COLLECTION", digitalPaid: d("100.00"), events: { create: { safeEvidence: { walletJournalId: "wallet-journal", walletAmount: "40.00", providerAmount: "60.00" } } } });
  update.mockClear();
  parent.checkoutId = "foreign-checkout";
  await expect(activateDepositCashOnDeliveryWithinTransaction(tx as never, command)).rejects.toThrow();
  expect(update).not.toHaveBeenCalled();
});
