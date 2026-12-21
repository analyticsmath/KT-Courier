import { Prisma } from "@prisma/client";
import { describe, it, expect, vi, beforeEach } from "vitest";
const mock = vi.hoisted(() => ({ bank: vi.fn(), wallet: vi.fn() }));
vi.mock("@/lib/marketplace-checkout/payment-funding", () => ({ assertMarketplaceCashJournals: mock.bank }));
vi.mock("@/lib/payments/verified-split-wallet-receipt", () => ({ verifiedSplitWalletAmount: mock.wallet }));
import { verifiedCustomerCashInTx } from "@/lib/rewards/customer-cash-evidence";
const d = (value: number) => new Prisma.Decimal(value);
const cash = {
  isQaAcceptance: false, orderId: "order", paymentId: "pmt", currency: "ZAR", policyMode: "DEPOSIT_PLUS_COD",
  authoritativePayable: d(200), digitalRequired: d(100), digitalPaid: d(100), cashObligation: d(100),
  cashCollected: d(100), cashReconciled: d(100), remittanceDiscrepancy: d(0), reconciledAt: new Date(),
  updatedAt: new Date(), status: "RECONCILED", collectionJournalId: "collection", reconciliationJournalId: "bank",
};
const payment = { id: "pmt", amount: d(75), isQaAcceptance: false, provider: "PAYSTACK", subjectType: "COURIER_ORDER", publicReference: "PAY-1" };
const input = { cash: cash as never, payment, orderId: "order", authoritativeTotal: d(200), digitalRequired: d(100), cashRequired: d(100) };
describe("customer cash reward funding", () => {
  beforeEach(() => { vi.resetAllMocks(); mock.wallet.mockResolvedValue(d(25)); });
  it("recognizes only exact bank-reconciled cash and not the wallet contribution", async () => {
    const evidence = await verifiedCustomerCashInTx({} as never, input);
    expect(evidence.complete).toBe(true);
    expect(evidence.amount.eq(100)).toBe(true);
    expect(mock.bank).toHaveBeenCalledWith({}, cash);
  });
  it("cannot award if collection is merely pending or deposits are partial", async () => {
    const pending = await verifiedCustomerCashInTx({} as never, { ...input, cash: { ...cash, status: "COLLECTED" } as never });
    expect(pending.complete).toBe(false);
    expect(pending.amount.isZero()).toBe(true);
    expect(mock.bank).not.toHaveBeenCalled();
    await expect(verifiedCustomerCashInTx({} as never, { ...input, cash: { ...cash, cashReconciled: d(99) } as never })).rejects.toThrow();
  });
  it("rejects mismatched order, payment, QA, transferred journal, and underfunded deposits", async () => {
    for (const patch of [{ paymentId: "other" }, { orderId: "other" }, { isQaAcceptance: true }, { reconciliationJournalId: null }, { cashObligation: d(101) }]) {
      await expect(verifiedCustomerCashInTx({} as never, { ...input, cash: { ...cash, ...patch } as never })).rejects.toThrow();
    }
    mock.wallet.mockResolvedValueOnce(d(0));
    await expect(verifiedCustomerCashInTx({} as never, input)).rejects.toThrow();
    mock.bank.mockRejectedValueOnce(new Error("foreign journal"));
    await expect(verifiedCustomerCashInTx({} as never, input)).rejects.toThrow("foreign journal");
  });
});
