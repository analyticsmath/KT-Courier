import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { consumeWalletSpendWithinTransaction, releaseWalletSpendWithinTransaction, reserveWalletSpendWithinTransaction } from "@/lib/services/wallet-spending.service";

const input = { owner: { ownerType: "CUSTOMER" as const, ownerId: "customer" }, amount: "20.00", operationId: "operation", subject: { subjectType: "MARKETPLACE_CHECKOUT" as const, subjectId: "checkout", subjectReference: "CK-1" }, fromReserved: true, reason: "cancel" };
const cases = [
  { execute: reserveWalletSpendWithinTransaction, category: "WALLET_SPEND_RESERVATION" },
  { execute: releaseWalletSpendWithinTransaction, category: "WALLET_SPEND_RELEASE" },
  { execute: consumeWalletSpendWithinTransaction, category: "WALLET_SPEND_CONSUMPTION" },
] as const;

describe.each(cases)("wallet posting replay: $category", ({ execute, category }) => {
  function fixture(metadata: Record<string, unknown> = {}) {
    const journal = { id: "journal", reference: "J-1", totalDebits: new Prisma.Decimal(20), totalCredits: new Prisma.Decimal(20),
      metadata: { category, operationId: input.operationId, ownerType: input.owner.ownerType, ownerId: input.owner.ownerId, subjectType: input.subject.subjectType, subjectId: input.subject.subjectId, subjectReference: input.subject.subjectReference, amount: input.amount, fromReserved: true, ...metadata } };
    const tx = { ledgerJournal: { findUnique: vi.fn().mockResolvedValue(journal) } } as unknown as Prisma.TransactionClient;
    return tx;
  }
  it("recognizes the exact replay without moving money", async () => {
    await expect(execute(fixture(), input)).resolves.toMatchObject({ replayed: true, journalId: "journal", amount: "20.00" });
  });
  it.each([{ ownerId: "other" }, { subjectId: "other" }, { amount: "25.00" }, { category: "OTHER" }])("rejects conflicting financial evidence %j", async metadata => {
    await expect(execute(fixture(metadata), input)).rejects.toMatchObject({ code: "LEDGER_IDEMPOTENCY_CONFLICT" });
  });
});
