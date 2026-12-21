import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { readWalletStatementInTx } from "@/lib/services/wallet-statement.service";

const d = (amount: string) => new Prisma.Decimal(amount);
const date = new Date("2026-12-17T10:00:00Z");
const item = (id: string, direction: "CREDIT" | "DEBIT", amount: string) => ({ id, direction, amount: d(amount), createdAt: date });
const db = (total: number, entries: ReturnType<typeof item>[], newer: object[] = []) => ({
  ledgerEntry: { count: vi.fn().mockResolvedValue(total), findMany: vi.fn().mockResolvedValue(entries), groupBy: vi.fn().mockResolvedValue(newer) },
});

describe("wallet statement balances", () => {
  it("reconciles credits and spending backwards from the same ledger snapshot", async () => {
    const tx = db(3, [item("c", "DEBIT", "12.00"), item("b", "CREDIT", "5.00"), item("a", "CREDIT", "50.00")]);
    const result = await readWalletStatementInTx(tx as never, { id: "account", currentBalance: d("43.00") }, { page: 1, pageSize: 20 });
    expect(result.data.map(row => row.statementBalanceAfter)).toEqual(["43.00", "55.00", "50.00"]);
    expect(tx.ledgerEntry.groupBy).not.toHaveBeenCalled();
  });
  it("subtracts later credits and restores later debits for an older page, scoped to the same account including tied timestamps", async () => {
    const tx = db(3, [item("a", "CREDIT", "50.00")], [
      { direction: "CREDIT", _sum: { amount: d("5.00") } },
      { direction: "DEBIT", _sum: { amount: d("12.00") } },
    ]);
    const result = await readWalletStatementInTx(tx as never, { id: "account", currentBalance: d("43.00") }, { page: 99, pageSize: 2 });
    expect(result.pagination).toEqual({ page: 2, pageSize: 2, total: 3, totalPages: 2 });
    expect(result.data.map(row => row.statementBalanceAfter)).toEqual(["50.00"]);
    expect(tx.ledgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId: "account" }, skip: 2, take: 2 }));
    expect(tx.ledgerEntry.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId: "account", OR: [{ createdAt: { gt: date } }, { createdAt: date, id: { gt: "a" } }] } }));
  });
  it("does not query or provision funds when no authorized account exists", async () => {
    const tx = db(0, []);
    expect(await readWalletStatementInTx(tx as never, null, { page: 9, pageSize: 20 })).toEqual({ data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } });
    expect(tx.ledgerEntry.count).not.toHaveBeenCalled();
  });
});
