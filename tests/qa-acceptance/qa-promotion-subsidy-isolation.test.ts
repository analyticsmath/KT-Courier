import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const mock = vi.hoisted(() => ({
  postLedgerJournalWithinTransaction: vi.fn(async (_tx, posting) => ({
    reference: `JRN-${posting.idempotencyKey}`,
  })),
  ensureQaPlatformSandboxAccountsInTx: vi.fn(async () => ({
    wallet: { id: "qa-wallet-1" },
    cashClearing: { id: "qa-clearing-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR" },
    fundsHeld: { id: "qa-held-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR" },
    commissionRevenue: { id: "qa-rev-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-COMMISSION-REVENUE-ZAR" },
    adjustment: { id: "qa-adj-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-ADJUSTMENT-ZAR" },
    codShortageSuspense: { id: "qa-cod-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-CASH-SHORT-OVER-SUSPENSE-ZAR" },
    promotionExpense: { id: "qa-promo-exp-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-PROMOTION-EXPENSE-ZAR" },
  })),
}));

vi.mock("@/lib/services/ledger-posting.service", () => ({
  postLedgerJournalWithinTransaction: mock.postLedgerJournalWithinTransaction,
}));

vi.mock("@/lib/qa-acceptance/ledger", () => ({
  ensureQaPlatformSandboxAccountsInTx: mock.ensureQaPlatformSandboxAccountsInTx,
}));

import {
  postPlatformSubsidyJournalInTx,
  reversePlatformSubsidyJournalInTx,
  PLATFORM_PROMOTION_EXPENSE_ACCOUNT_CODE,
  PLATFORM_CUSTOMER_FUNDS_HELD_ACCOUNT_CODE,
} from "@/lib/promotions/platform-subsidy-ledger.service";

function makeTx(opts: { orderIsQa?: boolean; adjIsQa?: boolean } = {}) {
  return {
    marketplaceOrder: {
      findUnique: vi.fn(async () => ({ isQaAcceptance: Boolean(opts.orderIsQa) })),
    },
    marketplaceStoreOrderAdjustment: {
      findUnique: vi.fn(async () => ({ storeOrder: { isQaAcceptance: Boolean(opts.adjIsQa) } })),
    },
    ledgerAccount: {
      findUnique: vi.fn(async ({ where }: { where: { code: string } }) => ({
        id: `comm-${where.code}`,
        code: where.code,
        currency: "ZAR",
        status: "ACTIVE",
      })),
    },
  } as unknown as Prisma.TransactionClient;
}

describe("QA promotion platform subsidy ledger isolation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("routes QA welcome subsidy postings to sandbox expense and sandbox funds-held accounts", async () => {
    const tx = makeTx({ orderIsQa: true });
    await postPlatformSubsidyJournalInTx(tx, {
      orderId: "morder-qa-1",
      orderPublicReference: "morder_qa_1",
      amount: "50.00",
    });

    expect(mock.ensureQaPlatformSandboxAccountsInTx).toHaveBeenCalledTimes(1);
    expect((tx.ledgerAccount.findUnique as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(mock.postLedgerJournalWithinTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        entries: [
          expect.objectContaining({ accountId: "qa-promo-exp-1", direction: "DEBIT", amount: "50.00" }),
          expect.objectContaining({ accountId: "qa-held-1", direction: "CREDIT", amount: "50.00" }),
        ],
      }),
    );
  });

  it("routes QA platform subsidy reversals to sandbox accounts", async () => {
    const tx = makeTx({ adjIsQa: true });
    await reversePlatformSubsidyJournalInTx(tx, {
      adjustmentId: "adj-qa-1",
      adjustmentPublicReference: "msadj_qa_1",
      amount: "25.00",
    });

    expect(mock.ensureQaPlatformSandboxAccountsInTx).toHaveBeenCalledTimes(1);
    expect((tx.ledgerAccount.findUnique as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(mock.postLedgerJournalWithinTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        entries: [
          expect.objectContaining({ accountId: "qa-held-1", direction: "DEBIT", amount: "25.00" }),
          expect.objectContaining({ accountId: "qa-promo-exp-1", direction: "CREDIT", amount: "25.00" }),
        ],
      }),
    );
  });

  it("preserves canonical commercial accounts for non-QA orders and adjustments", async () => {
    const tx = makeTx({ orderIsQa: false, adjIsQa: false });
    await postPlatformSubsidyJournalInTx(tx, {
      orderId: "morder-comm-1",
      orderPublicReference: "morder_comm_1",
      amount: "50.00",
    });

    expect(mock.ensureQaPlatformSandboxAccountsInTx).not.toHaveBeenCalled();
    expect(mock.postLedgerJournalWithinTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        entries: [
          expect.objectContaining({ accountId: `comm-${PLATFORM_PROMOTION_EXPENSE_ACCOUNT_CODE}`, direction: "DEBIT", amount: "50.00" }),
          expect.objectContaining({ accountId: `comm-${PLATFORM_CUSTOMER_FUNDS_HELD_ACCOUNT_CODE}`, direction: "CREDIT", amount: "50.00" }),
        ],
      }),
    );
  });
});
