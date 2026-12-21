import { Prisma } from "@prisma/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRefundTransactionMock } from "./refund-service-test-mocks";

const mocks = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));
import { listCustomerWalletTransactions } from "@/lib/services/customer-wallet.service";

const source = readFileSync(join(process.cwd(), "lib/services/customer-wallet.service.ts"), "utf8");
describe("customer wallet service", () => {
  it("provides a complete winner-reread transaction mock", () => {
    const tx = createRefundTransactionMock();
    expect(tx.wallet.findUnique).toBeTypeOf("function");
    expect(tx.ledgerAccount.upsert).toBeTypeOf("function");
    expect(tx.ledgerEntry.findMany).toBeTypeOf("function");
  });
  it("provisions default-zero liabilities only through the idempotent account primitive", () => {
    // Read-only balance selections are allowed in statements; provisioning
    // itself must never assign a balance, even an initial zero.
    const provision = source.slice(source.indexOf("export async function ensureCustomerRefundWallet("), source.indexOf("export async function getCustomerWalletSummary("));
    expect(provision).toMatch(/CUSTOMER_WALLET_AVAILABLE/);
    expect(provision).toMatch(/CUSTOMER_REFUND_HELD/);
    expect(provision).toMatch(/category:\s*"LIABILITY"/);
    expect(provision).toMatch(/ensureLedgerAccount/);
    expect(provision).not.toMatch(/currentBalance\s*:/);
  });
  it("reads journal-backed transactions for the requested customer and returns exact strings in a single snapshot", async () => {
    const tx = createRefundTransactionMock();
    const postedAt = new Date("2026-12-20T12:00:00Z");
    mocks.transaction.mockImplementation(async work => work(tx));
    tx.ledgerAccount.findFirst.mockResolvedValue({ id: "customer-account", currentBalance: new Prisma.Decimal("34.25") });
    tx.ledgerEntry.count.mockResolvedValue(1);
    tx.ledgerEntry.findMany.mockResolvedValue([{
      id: "entry", direction: "CREDIT", amount: new Prisma.Decimal("5.25"), createdAt: postedAt,
      journal: { reference: "journal", type: "ACCOUNT_TRANSFER", memo: "Wallet credit", metadata: { orderReference: "parcel" }, correlationId: "correlation", sourceReference: "WALLET:REF", createdByUserId: null, postedAt },
    }]);
    const result = await listCustomerWalletTransactions("customer", { page: 1, pageSize: 20 });
    expect(tx.ledgerAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ purpose: "CUSTOMER_WALLET_AVAILABLE", category: "LIABILITY", wallet: { ownerType: "CUSTOMER", ownerId: "customer", status: "ACTIVE" } }) }));
    expect(tx.ledgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId: "customer-account" } }));
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    expect(result.data).toEqual([expect.objectContaining({ journalReference: "journal", amount: "5.25", statementBalanceAfter: "34.25", orderReference: "parcel", postedAt: postedAt.toISOString(), actorType: "SYSTEM" })]);
    expect(tx.ledgerAccount.update).not.toHaveBeenCalled();
    expect(tx.ledgerAccount.upsert).not.toHaveBeenCalled();
    expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
  });
});
