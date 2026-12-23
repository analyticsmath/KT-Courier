import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
const authorities = vi.hoisted(() => ({ external: vi.fn(), wallet: vi.fn(), split: vi.fn(), cash: vi.fn() }));
vi.mock("@/lib/payments/canonical-external-receipt", () => ({ courierExternalReceiptSelect: {}, isBoundCourierExternalReceipt: authorities.external }));
vi.mock("@/lib/payments/verified-full-wallet-receipt", () => ({ verifiedFullWalletReceipt: authorities.wallet }));
vi.mock("@/lib/payments/verified-split-wallet-receipt", () => ({ verifiedSplitWalletReceipt: authorities.split }));
vi.mock("@/lib/payments/verified-cod-collection-receipt", () => ({ verifiedCodCollectionReceipt: authorities.cash }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {} }));
import { readCustomerTender, tenderNet, tenderPaid } from "@/lib/services/admin-customer-funding.service";

const amount = (n: string | number) => new Prisma.Decimal(n);
const carrier = { customerId: "buyer", id: "parcel", orderNumber: "KT-1" };
const checkout = { id: "checkout", customerUserId: "buyer", publicReference: "CHECKOUT" };
const market = { subjectType: "MARKETPLACE_CHECKOUT", order: null, marketplaceCheckout: checkout };
describe("customer directory tender accounting", () => {
  it("counts full and split wallet amounts once, associates cash with the original buyer not the courier child, and deducts only completed refunds", async () => {
    authorities.external.mockReturnValue(true);
    authorities.wallet.mockResolvedValue(true);
    authorities.split.mockResolvedValue({ amount: amount(30) });
    authorities.cash.mockResolvedValue({ amount: amount(40) });
    const db = {
      payment: { findMany: vi.fn().mockResolvedValue([
        { id: "one", userId: "buyer", subjectType: "COURIER_ORDER", order: carrier, provider: "PAYSTACK", amount: amount(60), metadata: { walletSplit: true, walletOwnerType: "CUSTOMER", walletOwnerId: "buyer" } },
        { id: "two", userId: "buyer", ...market, provider: "MANUAL", amount: amount(20) },
        { id: "three", userId: "buyer", ...market, provider: "PAYSTACK", amount: amount(40) },
      ]) },
      paymentRefund: { groupBy: vi.fn().mockResolvedValueOnce([{ customerUserId: "buyer", _sum: { amount: amount(10) } }]).mockResolvedValueOnce([]) },
      cashOnDelivery: { findMany: vi.fn().mockResolvedValue([{ id: "cod", order: { customerId: "unrelated", marketplaceStoreOrderBridge: { storeOrder: { marketplaceOrder: { customerUserId: "buyer" } } } } }]) },
      ledgerJournal: {},
    };
    const row = (await readCustomerTender(["buyer"], db as never)).get("buyer")!;
    expect(tenderPaid(row.COURIER_ORDER).toFixed(2)).toBe("90.00");
    expect(tenderNet(row.COURIER_ORDER).toFixed(2)).toBe("80.00");
    expect(tenderPaid(row.MARKETPLACE_CHECKOUT).toFixed(2)).toBe("100.00");
    expect(row.MARKETPLACE_CHECKOUT.wallet.toFixed(2)).toBe("20.00");
    expect(row.MARKETPLACE_CHECKOUT.cash.toFixed(2)).toBe("40.00");
    expect(db.payment.findMany.mock.calls[0][0].where.OR[0].order.marketplaceStoreOrderBridge).toEqual({ is: null });
    expect(db.paymentRefund.groupBy.mock.calls[0][0].where).toMatchObject({ beneficiaryStoreId: null, status: "SUCCEEDED", completionLedgerJournalId: { not: null } });
  });
  it("does not add unverified or mismatched payments, wallet amounts or cash", async () => {
    authorities.external.mockReturnValueOnce(false).mockReturnValueOnce(true);
    authorities.wallet.mockResolvedValue(false);
    authorities.cash.mockResolvedValue(null);
    authorities.split.mockReset();
    const db = {
      payment: { findMany: vi.fn().mockResolvedValue([
        { id: "one", userId: "buyer", subjectType: "COURIER_ORDER", order: carrier, provider: "PAYSTACK", amount: amount(90) },
        { id: "two", userId: "buyer", ...market, provider: "PAYSTACK", amount: amount(30), metadata: { walletSplit: true, walletOwnerType: "CUSTOMER", walletOwnerId: "other" } },
        { id: "three", userId: "buyer", ...market, provider: "MANUAL", amount: amount(40) },
      ]) },
      paymentRefund: { groupBy: vi.fn().mockResolvedValue([]) },
      cashOnDelivery: { findMany: vi.fn().mockResolvedValue([{ id: "cod", order: { customerId: "buyer", marketplaceStoreOrderBridge: null } }]) },
      ledgerJournal: {},
    };
    const row = (await readCustomerTender(["buyer"], db as never)).get("buyer")!;
    expect(tenderPaid(row.COURIER_ORDER).toFixed(2)).toBe("0.00");
    expect(row.COURIER_ORDER.evidenceIssues).toBe(2);
    expect(tenderPaid(row.MARKETPLACE_CHECKOUT).toFixed(2)).toBe("30.00");
    expect(row.MARKETPLACE_CHECKOUT.evidenceIssues).toBe(2);
    expect(authorities.split).not.toHaveBeenCalled();
  });
});
