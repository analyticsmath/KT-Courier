import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { LedgerError } from "@/lib/ledger/errors";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { buildReversalEntries } from "@/lib/ledger/reversal-policy";
import { PROMOTION_ACCOUNT_CODES } from "@/lib/promotions/promotion-ledger-policy";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import { postLedgerJournalWithinTransaction } from "./ledger-posting.service";
import { customerAccountPrefix } from "./customer-wallet.service";
import { AdminWalletReversalError, isUntouchedAdminWalletGrant, validateAdminWalletReversal } from "./admin-customer-wallet-reversal-policy";

function fields(value: Prisma.JsonValue) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Full, source-bound correction of an unspent owner grant. No refund,
 * reward, cash deposit, held money or arbitrary debit is eligible. */
export async function reverseCustomerWalletGrantBySuperAdmin(input: Readonly<{
  actorUserId: string; customerUserId: string; grantReference: string; reason: string; operationId: string;
}>) {
  const command = validateAdminWalletReversal({ grantReference: input.grantReference, reason: input.reason, operationId: input.operationId });
  if (!input.actorUserId || !input.customerUserId || input.actorUserId === input.customerUserId) {
    throw new AdminWalletReversalError("UNAUTHORIZED", "A distinct superuser and customer are required.");
  }
  const idempotencyKey = "admin-wallet-reversal-" + createHash("sha256").update(command.operationId).digest("hex").toUpperCase();
  return withLedgerRetry(() => prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${input.customerUserId} FOR UPDATE`);
    const [actor, customer] = await Promise.all([
      tx.user.findUnique({ where: { id: input.actorUserId }, select: { role: true, status: true, isQaAcceptance: true } }),
      tx.user.findUnique({ where: { id: input.customerUserId }, select: { role: true, status: true, isQaAcceptance: true } }),
    ]);
    if (!actor || actor.role !== "SUPER_ADMIN" || actor.status !== "ACTIVE" || actor.isQaAcceptance) {
      throw new AdminWalletReversalError("UNAUTHORIZED", "Only an active superuser may correct a customer wallet grant.");
    }
    const missing = () => new AdminWalletReversalError("GRANT_NOT_FOUND", "No matching owner-funded grant was found for this active customer.");
    if (!customer || customer.role !== "CUSTOMER" || customer.status !== "ACTIVE" || customer.isQaAcceptance) throw missing();

    const original = await tx.ledgerJournal.findUnique({ where: { reference: command.grantReference }, include: {
      entries: { orderBy: { sequence: "asc" }, include: { account: { include: { wallet: true } } } },
      reversalJournal: { select: { id: true } },
    } });
    const meta = fields(original?.metadata ?? null);
    if (!original || original.type !== "GENERAL" || original.currency !== "ZAR" || original.reversalOfJournalId ||
        !original.sourceReference?.startsWith("ADMIN_WALLET_GRANT:") || meta.category !== "ADMIN_CUSTOMER_WALLET_GRANT" ||
        meta.customerUserId !== input.customerUserId || meta.funding !== "PLATFORM_PROMOTION_EXPENSE" ||
        original.entries.length !== 2 || !original.totalDebits.gt(0) || !original.totalDebits.equals(original.totalCredits)) throw missing();
    const credit = original.entries.find(e => e.direction === "CREDIT" && e.amount.equals(original.totalCredits) &&
      e.account.code === `${customerAccountPrefix(input.customerUserId)}-WALLET-ZAR` && e.account.purpose === "CUSTOMER_WALLET_AVAILABLE" &&
      e.account.category === "LIABILITY" && !e.account.allowNegative && e.account.wallet.ownerType === "CUSTOMER" &&
      e.account.wallet.ownerId === input.customerUserId && !e.account.wallet.isQaIsolated);
    const debit = original.entries.find(e => e.direction === "DEBIT" && e.amount.equals(original.totalDebits) &&
      e.account.code === PROMOTION_ACCOUNT_CODES.PLATFORM_EXPENSE && e.account.purpose === "PLATFORM_PROMOTION_EXPENSE" &&
      e.account.category === "EXPENSE" && e.account.wallet.ownerType === "PLATFORM" &&
      e.account.wallet.ownerId === "platform" && !e.account.wallet.isQaIsolated);
    if (!credit || !debit) throw missing();

    const existed = await tx.ledgerJournal.findUnique({ where: { idempotencyKey }, select: { id: true, reversalOfJournalId: true } });
    if (existed && existed.reversalOfJournalId !== original.id) throw new LedgerError("LEDGER_IDEMPOTENCY_CONFLICT", "Correction operation already used.");
    const replay = Boolean(existed && original.reversalJournal?.id === existed.id);
    if (!replay && original.reversalJournal) throw new AdminWalletReversalError("GRANT_NOT_REVERSIBLE", "This grant has already been reversed.");

    // Match the canonical ledger lock order before checking the immutable
    // debit watermark. Serializable retries prevent spend/reversal races.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "LedgerAccount" WHERE "id" IN (${Prisma.join([credit.accountId, debit.accountId].sort())}) ORDER BY "id" ASC FOR UPDATE`);
    const account = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: credit.accountId } });
    if (!replay && !isUntouchedAdminWalletGrant(meta.debitTotalAtGrant, account.debitTotal, account.currentBalance, original.totalCredits)) {
      throw new AdminWalletReversalError("GRANT_NOT_REVERSIBLE", "This grant may have been spent or reserved. It requires financial review; other customer funds will not be deducted.");
    }

    const correction = await postLedgerJournalWithinTransaction(tx, {
      idempotencyKey, type: "REVERSAL", currency: "ZAR", reversalOfJournalId: original.id,
      sourceReference: `REVERSAL:${original.reference}`, correlationId: command.operationId,
      actor: { kind: "USER", userId: input.actorUserId },
      memo: `Superuser correction of owner-funded wallet grant: ${command.reason}`,
      metadata: { category: "ADMIN_CUSTOMER_WALLET_GRANT_REVERSAL", originalJournalReference: original.reference,
        customerUserId: input.customerUserId, actorUserId: input.actorUserId, reason: command.reason },
      entries: buildReversalEntries({ ...original, reversalJournal: replay ? null : original.reversalJournal }),
    });
    if (!replay) await recordAdminAlertIntentInTx(tx, {
      eventType: "WALLET_CREDIT_REVERSED", aggregateReference: `wallet-grant-reversal:${correction.reference}`,
      adminPath: `/admin/users/${input.customerUserId}/wallet-credit`,
      title: `Owner-funded wallet grant corrected (${correction.reference})`,
      summary: `R${original.totalCredits.toFixed(2)} of unspent owner-funded credit was reversed.`,
      metadata: { journalReference: correction.reference, originalJournalReference: original.reference, customerUserId: input.customerUserId, actorUserId: input.actorUserId },
    });
    const projection = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: credit.accountId }, select: { currentBalance: true } });
    return { journalReference: correction.reference, originalJournalReference: original.reference,
      amount: original.totalCredits.toFixed(2), availableBalanceAfter: projection.currentBalance.toFixed(2),
      status: replay ? "REPLAYED" as const : "REVERSED" as const };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }));
}

/** Recent source grants, not unrelated wallet credits. Eligibility is
 * informational; the mutation repeats every check under a database lock. */
export async function listRecentCustomerWalletGrants(customerUserId: string) {
  const journals = await prisma.ledgerJournal.findMany({
    where: {
      type: "GENERAL", currency: "ZAR", reversalJournal: { is: null },
      sourceReference: { startsWith: "ADMIN_WALLET_GRANT:" },
      metadata: { path: ["category"], equals: "ADMIN_CUSTOMER_WALLET_GRANT" },
      entries: { some: { direction: "CREDIT", account: { purpose: "CUSTOMER_WALLET_AVAILABLE",
        wallet: { ownerType: "CUSTOMER", ownerId: customerUserId, isQaIsolated: false } } } },
    },
    orderBy: [{ postedAt: "desc" }, { id: "desc" }], take: 20,
    include: { entries: { where: { direction: "CREDIT" }, include: { account: true } } },
  });
  return journals.flatMap(journal => {
    const meta = fields(journal.metadata);
    const credit = journal.entries[0];
    if (!credit || meta.customerUserId !== customerUserId) return [];
    return [{ reference: journal.reference, amount: journal.totalCredits.toFixed(2), postedAt: journal.postedAt.toISOString(),
      eligible: isUntouchedAdminWalletGrant(meta.debitTotalAtGrant, credit.account.debitTotal, credit.account.currentBalance, journal.totalCredits) }];
  });
}
