import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { assertMarketplaceDigitalFunding } from "@/lib/marketplace-checkout/payment-funding";
import { verifiedSplitWalletAmount } from "@/lib/payments/verified-split-wallet-receipt";

const d = (value: string) => new Prisma.Decimal(value);
function fixture() {
  const payment = {
    publicReference: "PAY-SPLIT", subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: "checkout-1",
    status: "SUCCEEDED", provider: "PAYSTACK", amount: d("60.00"), currency: "ZAR",
    metadata: { walletSplit: true, walletAmount: "40.00", walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" },
    successfulAttempt: { status: "SUCCEEDED" },
    successWebhookEvent: { processingStatus: "APPLIED", signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true },
    successLedgerJournal: {
      type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", totalDebits: d("60.00"), totalCredits: d("60.00"),
      entries: [
        { direction: "DEBIT", amount: d("60.00"), account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
        { direction: "CREDIT", amount: d("60.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
      ],
    },
  };
  const journal = {
    type: "ACCOUNT_TRANSFER", currency: "ZAR", sourceReference: "WALLET_CONSUME:PAY-SPLIT",
    totalDebits: d("40.00"), totalCredits: d("40.00"), reversalOfJournalId: null, reversalJournal: null as null | { id: string },
    metadata: { category: "WALLET_SPEND_CONSUMPTION", fromReserved: true, subjectType: payment.subjectType, subjectId: payment.marketplaceCheckoutId, subjectReference: payment.publicReference, amount: "40.00", ownerType: "CUSTOMER", ownerId: "customer-1" },
    entries: [
      { direction: "DEBIT", amount: d("40.00"), account: { code: "CUSTOMER-1-WALLET-RESERVED-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "CUSTOMER", ownerId: "customer-1", isQaIsolated: false } } },
      { direction: "CREDIT", amount: d("40.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
    ],
  };
  const findUnique = vi.fn().mockResolvedValue(journal);
  return { payment, journal, findUnique, tx: { ledgerJournal: { findUnique } } as never };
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
  it("does not inflate a normal provider receipt using incidental wallet metadata", async () => {
    const { payment, tx, findUnique } = fixture();
    payment.metadata.walletSplit = false;
    await expect(assertMarketplaceDigitalFunding(tx, payment, "60.00")).resolves.toEqual(d("60.00"));
    expect(findUnique).not.toHaveBeenCalled();
  });
});
