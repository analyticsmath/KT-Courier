import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { assertCashReadyForDeliveryWithinTransaction } from "@/lib/services/cash-on-delivery.service";
import { describeCourierOrderPaymentSplitFromDb } from "@/lib/services/courier-payment-split-summary";
import { platformFundsHeldCodeForIsolation, platformWalletOwnerIdForIsolation } from "@/lib/qa-acceptance/ledger";

const amount = new Prisma.Decimal("57.50");
const decimalZero = new Prisma.Decimal(0);

function fixture(qa: boolean, receiptQa = qa) {
  const cod = {
    id: "cod-1", orderId: "order-1", publicReference: "COD-1",
    policyMode: "FULL_COD", isQaAcceptance: qa, status: "COLLECTED",
    authoritativePayable: amount, digitalRequired: decimalZero, digitalPaid: decimalZero,
    cashObligation: amount, cashCollected: amount, collectorDriverId: "driver-1",
    collectedAt: new Date(), collectionOperationId: "collection-1", collectionJournalId: "journal-1",
    events: [], order: { isQaAcceptance: qa },
  };
  const journal = {
    id: "journal-1", type: "GENERAL", currency: "ZAR", reversalJournal: null as null | { id: string },
    reversalOfJournalId: null,
    idempotencyKey: "cod-collect:collection-1", sourceReference: "COD:COD-1:COLLECTION",
    correlationId: "COD-1", totalDebits: amount, totalCredits: amount,
    entries: [
      { direction: "DEBIT", lineCode: "DRIVER_CASH_CUSTODY", amount,
        account: { code: "DRIVER-COD-CASH-DRIVER1", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR",
          wallet: { ownerType: "DRIVER", ownerId: "driver-1", isQaIsolated: receiptQa } } },
      { direction: "CREDIT", lineCode: "CUSTOMER_FUNDS_HELD", amount,
        account: { code: platformFundsHeldCodeForIsolation(receiptQa), purpose: "HELD", category: "LIABILITY", currency: "ZAR",
          wallet: { ownerType: "PLATFORM", ownerId: platformWalletOwnerIdForIsolation(receiptQa), isQaIsolated: receiptQa } } },
    ],
  };
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: cod.id }]),
    cashOnDelivery: { findUnique: vi.fn().mockResolvedValue(cod) },
    order: { findUnique: vi.fn().mockResolvedValue({
      id: cod.orderId, orderNumber: "KT-1", isQaAcceptance: qa, status: "DELIVERED",
      cashOnDelivery: cod, payments: [],
    }) },
    ledgerJournal: { findUnique: vi.fn().mockResolvedValue(journal) },
  };
  return { cod, journal, db };
}

describe("courier COD custody proof", () => {
  it.each([false, true])("permits only the exact verified collection in the order's own ledger lane (QA=%s)", async qa => {
    const {db} = fixture(qa);
    await expect(assertCashReadyForDeliveryWithinTransaction(db as never, "order-1", "driver-1")).resolves.toBeUndefined();
  });

  it.each([false, true])("blocks a receipt from the other ledger lane (QA=%s)", async qa => {
    const {db} = fixture(qa, !qa);
    await expect(assertCashReadyForDeliveryWithinTransaction(db as never, "order-1", "driver-1")).rejects.toMatchObject({code: "COD_COLLECTION_REQUIRED"});
  });

  it("blocks a reversed collection even when the COD row says collected", async () => {
    const {db, journal} = fixture(false);
    journal.reversalJournal = { id: "reversal-1" };
    await expect(assertCashReadyForDeliveryWithinTransaction(db as never, "order-1", "driver-1")).rejects.toMatchObject({code: "COD_COLLECTION_REQUIRED"});
  });

  it.each([false, true])("does not ask a customer to pay cash again after a confirmed collection (QA=%s)", async qa => {
    const {db} = fixture(qa);
    const summary = await describeCourierOrderPaymentSplitFromDb(db as never, "order-1");
    expect(summary).toMatchObject({cashDueZar: "0.00", cashCollectedZar: "57.50", mode: "FULL_COD"});
    expect(summary?.acceptanceBody).toContain("R57.50 cash was recorded by the driver");
    expect(summary?.acceptanceBody).not.toContain("cash is due");
    expect(summary?.acceptanceTitle).not.toContain("cash on delivery)");
  });

  it("does not claim collection without a matching custody journal", async () => {
    const {db, journal} = fixture(false);
    journal.reversalJournal = {id: "reversal-1"};
    await expect(describeCourierOrderPaymentSplitFromDb(db as never, "order-1")).resolves.toBeNull();
  });
});
