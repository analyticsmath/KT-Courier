import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { recordCashCollection } from "@/lib/services/cash-on-delivery.service";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  capacity: vi.fn(),
  journal: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: { $transaction: mocks.transaction },
}));
vi.mock("@/lib/services/driver-cash-capacity.service", () => ({
  assertDriverCashCapacityForCollection: mocks.capacity,
}));
vi.mock("@/lib/services/ledger-posting.service", () => ({
  postLedgerJournalWithinTransaction: mocks.journal,
}));
vi.mock("@/lib/services/wallet-account.service", () => ({
  ensureWalletForOwner: vi.fn(async (input: { ownerType: string; ownerId: string }) => ({
    id: input.ownerType + ":" + input.ownerId,
  })),
  ensureLedgerAccount: vi.fn(async (input: { code: string }) => ({ id: input.code })),
}));
vi.mock("@/lib/qa-acceptance/ledger", () => ({
  ensureOwnerWalletIsolatedForQaInTx: vi.fn(),
  ensureQaPlatformSandboxAccountsInTx: vi.fn(),
  platformFundsHeldCodeForIsolation: vi.fn(() => "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR"),
  platformWalletOwnerIdForIsolation: vi.fn(() => "platform"),
}));
vi.mock("@/lib/notifications/courier-cash-publication", () => ({
  recordCourierCashEventInTx: mocks.publish,
}));

const request = {
  orderId: "order-1", collectorDriverId: "driver-1", actorUserId: "driver-user-1",
  amount: "89.50", operationId: "collection-1",
};

function fixture(mode: "PROVIDER" | "SPLIT_WALLET" | "FULL_WALLET" = "SPLIT_WALLET") {
  const split = mode === "SPLIT_WALLET";
  const walletOnly = mode === "FULL_WALLET";
  const payment = {
    id: "payment-1", publicReference: "pay-deposit-1", orderId: request.orderId,
    subjectType: "COURIER_ORDER", status: "SUCCEEDED",
    provider: walletOnly ? "MANUAL" : "PAYSTACK",
    amount: new Prisma.Decimal(split ? "64.50" : "89.50"),
    successLedgerJournalId: (walletOnly ? "wallet-consume-1" : "provider-receipt-1") as string | null,
    successLedgerJournal: { id: "provider-receipt-1", type: "EXTERNAL_PAYMENT_RECEIPT", correlationId: "pay-deposit-1", currency: "ZAR",
      reversalOfJournalId: null, reversalJournal: null,
      totalDebits: new Prisma.Decimal(split ? "64.50" : "89.50"), totalCredits: new Prisma.Decimal(split ? "64.50" : "89.50"),
      entries: [
        { direction: "DEBIT", amount: new Prisma.Decimal(split ? "64.50" : "89.50"), account: { code: "PLATFORM-CASH-CLEARING-ZAR", category: "ASSET", purpose: "CASH_CLEARING" } },
        { direction: "CREDIT", amount: new Prisma.Decimal(split ? "64.50" : "89.50"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", category: "LIABILITY", purpose: "HELD" } },
      ],
    },
    reconciliationStatus: "NOT_REQUIRED", currency: "ZAR", creationIdempotencyKey: "deposit-operation-1", isQaAcceptance: false,
    metadata: (split
      ? { walletSplit: true, walletAmount: "25.00", walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1", totalPayableAmount: "89.50" }
      : walletOnly
        ? { walletSettled: true, walletAmount: "89.50", walletJournalId: "wallet-consume-1", walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" }
        : {}) as Record<string, unknown>,
  };
  const order = {
    id: request.orderId, orderNumber: "KT-DEPOSIT-1", status: "IN_TRANSIT",
    currentDriverProfileId: request.collectorDriverId, isQaAcceptance: false, customerId: "customer-1", storeId: null,
    pricingSnapshot: {},
  };
  const cod = {
    id: "cod-1", publicReference: "COD-1", orderId: request.orderId, order,
    status: "READY_FOR_COLLECTION", policyMode: "DEPOSIT_PLUS_COD",
    paymentId: payment.id, digitalRequired: new Prisma.Decimal("89.50"),
    digitalPaid: new Prisma.Decimal("89.50"), cashObligation: new Prisma.Decimal("89.50"),
    cashCollected: new Prisma.Decimal("0.00"), isQaAcceptance: false,
    events: [{
      safeEvidence: (split
        ? { providerAmount: "64.50", walletAmount: "25.00", walletJournalId: "wallet-consume-1" }
        : { providerAmount: "89.50", walletAmount: "0.00", walletJournalId: null }) as Record<string, unknown>,
    }],
  };
  const walletAmount = new Prisma.Decimal(walletOnly ? "89.50" : "25.00");
  const walletReceipt = {
    id: "wallet-consume-1", type: "ACCOUNT_TRANSFER", currency: "ZAR",
    sourceReference: `WALLET_CONSUME:${walletOnly ? order.orderNumber : payment.publicReference}`.toUpperCase(),
    idempotencyKey: `wallet-consume:${payment.creationIdempotencyKey}`, correlationId: payment.publicReference,
    totalDebits: walletAmount, totalCredits: walletAmount, reversalOfJournalId: null,
    reversalJournal: null as null | { id: string },
    metadata: { category: "WALLET_SPEND_CONSUMPTION", fromReserved: !walletOnly, operationId: payment.creationIdempotencyKey,
      subjectType: "COURIER_ORDER", subjectId: request.orderId, subjectReference: walletOnly ? order.orderNumber : payment.publicReference,
      ownerType: "CUSTOMER", ownerId: "customer-1", amount: walletAmount.toFixed(2) },
    entries: [
      { direction: "DEBIT", amount: walletAmount, account: { code: walletOnly ? "CUSTOMER-AVAILABLE-ZAR" : "CUSTOMER-RESERVED-ZAR", category: "LIABILITY", purpose: walletOnly ? "CUSTOMER_WALLET_AVAILABLE" : "HELD", currency: "ZAR", wallet: { ownerType: "CUSTOMER", ownerId: "customer-1", isQaIsolated: false } } },
      { direction: "CREDIT", amount: walletAmount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", category: "LIABILITY", purpose: "HELD", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
    ],
  };
  const tx = {
    ledgerJournal: { findUnique: vi.fn().mockResolvedValue(split || walletOnly ? walletReceipt : null) },
    $queryRaw: vi.fn().mockResolvedValue([{ id: cod.id }]),
    payment: { findUnique: vi.fn().mockResolvedValue(payment) },
    order: { findMany: vi.fn(async () => [{
      ...order, cashOnDelivery: cod, payments: [payment], marketplaceStoreOrderBridge: null,
    }]) },
    cashOnDelivery: {
      findUnique: vi.fn().mockResolvedValue(cod),
      update: vi.fn(async (input: {
        data: { status: string; cashCollected: { increment: Prisma.Decimal } };
      }) => ({
        ...cod, status: input.data.status,
        cashCollected: cod.cashCollected.add(input.data.cashCollected.increment),
      })),
    },
  };
  mocks.transaction.mockImplementation(async (run: (client: typeof tx) => Promise<unknown>) => run(tx));
  return { tx, cod, payment, walletReceipt };
}

describe("COD collection uses the same verified deposit funding as fulfilment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.capacity.mockResolvedValue(undefined);
    mocks.journal.mockResolvedValue({ id: "custody-journal-1" });
    mocks.publish.mockResolvedValue(undefined);
  });

  it.each(["PROVIDER", "SPLIT_WALLET", "FULL_WALLET"] as const)(
    "collects only the cash balance after a verified %s deposit",
    async (mode) => {
      const { tx } = fixture(mode);
      const result = await recordCashCollection(request);
      expect(result.status).toBe("COLLECTED");
      expect(result.cashCollected.toFixed(2)).toBe("89.50");
      expect(mocks.capacity).toHaveBeenCalledWith(
        tx, request.collectorDriverId, request.orderId, new Prisma.Decimal("89.50"),
      );
      expect(mocks.journal).toHaveBeenCalledTimes(1);
      expect(mocks.journal).toHaveBeenCalledWith(tx, expect.objectContaining({
        idempotencyKey: "cod-collect:collection-1",
        entries: [
          expect.objectContaining({ direction: "DEBIT", amount: "89.50", lineCode: "DRIVER_CASH_CUSTODY" }),
          expect.objectContaining({ direction: "CREDIT", amount: "89.50", lineCode: "CUSTOMER_FUNDS_HELD" }),
        ],
      }));
      expect(tx.cashOnDelivery.update).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses cash collection when a full-wallet deposit has no original ledger receipt", async () => {
    const { tx } = fixture("FULL_WALLET");
    tx.ledgerJournal.findUnique.mockResolvedValue(null);
    await expect(recordCashCollection(request)).rejects.toMatchObject({ code: "COD_DEPOSIT_NOT_SATISFIED" });
    expect(mocks.capacity).not.toHaveBeenCalled();
    expect(mocks.journal).not.toHaveBeenCalled();
  });

  it("rejects high-risk cash collection even with a fully verified deposit", async () => {
    const { cod } = fixture("PROVIDER");
    cod.events.push({ safeEvidence: { originRegionId: "restricted", highRiskRegionIdsAtDecision: ["restricted"] } });
    await expect(recordCashCollection(request)).rejects.toMatchObject({ code: "COD_COLLECTOR_NOT_AUTHORIZED" });
    expect(mocks.journal).not.toHaveBeenCalled();
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it.each([
    "missing wallet journal", "foreign wallet journal pointer", "missing wallet posting", "reversed wallet posting", "wrong wallet amount", "wrong provider amount",
    "missing deposit journal", "payment held for reconciliation", "unverified payment",
    "foreign payment link", "short digital deposit",
  ])("refuses %s before posting driver cash", async (reason) => {
    const { tx, cod, payment, walletReceipt } = fixture();
    switch (reason) {
      case "missing wallet journal": cod.events[0].safeEvidence.walletJournalId = null; break;
      case "foreign wallet journal pointer": cod.events[0].safeEvidence.walletJournalId = "foreign-journal"; break;
      case "missing wallet posting": tx.ledgerJournal.findUnique.mockResolvedValue(null); break;
      case "reversed wallet posting": walletReceipt.reversalJournal = { id: "reversal-1" }; break;
      case "wrong wallet amount": cod.events[0].safeEvidence.walletAmount = "24.99"; break;
      case "wrong provider amount": cod.events[0].safeEvidence.providerAmount = "64.49"; break;
      case "missing deposit journal": payment.successLedgerJournalId = null; break;
      case "payment held for reconciliation": payment.reconciliationStatus = "REQUIRED"; break;
      case "unverified payment": payment.status = "PROCESSING"; break;
      case "foreign payment link": cod.paymentId = "another-payment"; break;
      case "short digital deposit": cod.digitalPaid = new Prisma.Decimal("89.49"); break;
    }
    await expect(recordCashCollection(request)).rejects.toMatchObject({
      code: "COD_DEPOSIT_NOT_SATISFIED",
    });
    expect(mocks.capacity).not.toHaveBeenCalled();
    expect(mocks.journal).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(tx.cashOnDelivery.update).not.toHaveBeenCalled();
  });
});
