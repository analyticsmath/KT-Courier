import { Prisma } from "@prisma/client";

/** Canonical persisted courier payment shape for dispatch and lifecycle tests. */
export function courierProviderReceipt(input: { orderId: string; paymentId: string; reference: string; journalId: string; amount: string }) {
  const amount = new Prisma.Decimal(input.amount);
  return {
    id: input.paymentId, publicReference: input.reference, orderId: input.orderId,
    subjectType: "COURIER_ORDER", provider: "PAYSTACK", status: "SUCCEEDED", currency: "ZAR",
    metadata: null, amount, isQaAcceptance: false, reconciliationStatus: "RESOLVED",
    successLedgerJournalId: input.journalId,
    successLedgerJournal: { id: input.journalId, currency: "ZAR", type: "EXTERNAL_PAYMENT_RECEIPT",
      correlationId: input.reference, totalDebits: amount, totalCredits: amount,
      reversalOfJournalId: null, reversalJournal: null,
      entries: [
        { direction: "DEBIT", amount, account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
        { direction: "CREDIT", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
      ],
    },
  };
}
