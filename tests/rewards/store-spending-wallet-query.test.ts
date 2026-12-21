import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), wallet: vi.fn(), count: vi.fn(), entries: vi.fn(), newer: vi.fn(), transaction: vi.fn(),
}));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mocks.access }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));
import { getStoreSpendingWallet } from "@/lib/services/store-spending-wallet-query.service";

const account = (id: string, purpose: string, balance: string) => ({
  id, purpose, currentBalance: new Prisma.Decimal(balance), category: "LIABILITY", status: "ACTIVE", allowNegative: false,
});

describe("store delivery wallet query", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.access.mockResolvedValue({ store: { id: "authorized-store" } });
    mocks.transaction.mockImplementation(callback => callback({
      wallet: { findUnique: mocks.wallet },
      ledgerEntry: { count: mocks.count, findMany: mocks.entries, groupBy: mocks.newer },
    }));
    mocks.wallet.mockResolvedValue({ status: "ACTIVE", accounts: [
      account("available", "STORE_REFERRAL_WALLET_AVAILABLE", "5.00"),
      account("reserved", "HELD", "2.00"),
      account("refund", "CUSTOMER_REFUND_HELD", "3.00"),
    ] });
    mocks.count.mockResolvedValue(21);
    mocks.newer.mockResolvedValue([]);
    mocks.entries.mockResolvedValue([{ id: "entry", createdAt: new Date("2026-12-17T10:00:00Z"), direction: "CREDIT", amount: new Prisma.Decimal("5.00"),
      journal: { reference: "JOURNAL-1", type: "GENERAL", postedAt: new Date("2026-12-17T10:00:00Z"), createdByUserId: null } }]);
  });

  it("reads only the authorized store's spending liabilities and ledger entries, with stable pagination", async () => {
    const result = await getStoreSpendingWallet("owner", "authorized-store", 2);
    expect(mocks.access).toHaveBeenCalledWith("owner", "finance", "authorized-store");
    expect(mocks.wallet).toHaveBeenCalledWith(expect.objectContaining({ where: {
      ownerType_ownerId_currency: { ownerType: "STORE", ownerId: "authorized-store", currency: "ZAR" },
    } }));
    expect(mocks.entries).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId: "available" }, skip: 20, take: 20 }));
    expect(result).toMatchObject({ readable: true, page: 2, pageCount: 2, availableBalance: "5.00", reservedBalance: "2.00", refundHeldBalance: "3.00", transactions: [{ reference: "JOURNAL-1", amount: "5.00", direction: "CREDIT", actor: "SYSTEM" }] });
    expect(result.transactions[0]).not.toHaveProperty("accountId");
  });

  it("denies unauthorized store access before any financial reads", async () => {
    mocks.access.mockRejectedValue(new Error("permission denied"));
    await expect(getStoreSpendingWallet("owner", "foreign-store", 1)).rejects.toThrow("permission denied");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("shows a genuine empty wallet without provisioning financial accounts", async () => {
    mocks.wallet.mockResolvedValue(null);
    expect(await getStoreSpendingWallet("owner", "authorized-store", 100)).toMatchObject({ availableBalance: "0.00", page: 1, pageCount: 0, transactions: [] });
    expect(mocks.entries).not.toHaveBeenCalled();
  });

  it("never advertises restricted wallet funds as spendable", async () => {
    mocks.wallet.mockResolvedValue({ status: "FROZEN", accounts: [account("available", "STORE_REFERRAL_WALLET_AVAILABLE", "5.00")] });
    expect(await getStoreSpendingWallet("owner", "authorized-store", 1)).toMatchObject({ readable: false, availableBalance: null, transactions: [] });
    expect(mocks.entries).not.toHaveBeenCalled();
  });
});
