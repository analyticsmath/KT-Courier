import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { storeAccess } from "@/lib/client-platform/store-access";
import { readWalletStatementInTx } from "./wallet-statement.service";

const PAGE_SIZE = 20;
const SPENDING_PURPOSES = ["STORE_REFERRAL_WALLET_AVAILABLE", "HELD", "CUSTOMER_REFUND_HELD"] as const;

/** The nonwithdrawable delivery wallet is separate from seller earnings.
 * Read only canonical, store-owned liabilities; never provision accounts
 * or copy a balance from the legacy wallet transaction table on a GET.
 */
export async function getStoreSpendingWallet(userId: string, explicitStoreId: string, requestedPage: number) {
  const access = await storeAccess(userId, "finance", explicitStoreId);
  return prisma.$transaction(async tx => {
    const wallet = await tx.wallet.findUnique({
      where: { ownerType_ownerId_currency: { ownerType: "STORE", ownerId: access.store.id, currency: "ZAR" } },
      select: {
        status: true,
        accounts: {
          where: { currency: "ZAR", purpose: { in: [...SPENDING_PURPOSES] } },
          select: { id: true, purpose: true, currentBalance: true, category: true, status: true, allowNegative: true },
        },
      },
    });
    const accounts = wallet?.accounts ?? [];
    const available = accounts.find(account => account.purpose === "STORE_REFERRAL_WALLET_AVAILABLE");
    const reserved = accounts.find(account => account.purpose === "HELD");
    const refundHeld = accounts.find(account => account.purpose === "CUSTOMER_REFUND_HELD");
    const readable = !wallet || (wallet.status === "ACTIVE" && accounts.every(account =>
      account.category === "LIABILITY" && account.status === "ACTIVE" && !account.allowNegative));
    const statement = await readWalletStatementInTx(tx, readable && available ? available : null, { page: requestedPage, pageSize: PAGE_SIZE });
    return {
      readable,
      availableBalance: readable ? available?.currentBalance.toFixed(2) ?? "0.00" : null,
      reservedBalance: readable ? reserved?.currentBalance.toFixed(2) ?? "0.00" : null,
      refundHeldBalance: readable ? refundHeld?.currentBalance.toFixed(2) ?? "0.00" : null,
      page: statement.pagination.page, pageCount: statement.pagination.totalPages,
      transactions: statement.data.map(entry => ({
        id: entry.id, reference: entry.journal.reference, type: entry.journal.type,
        postedAt: entry.journal.postedAt.toISOString(), direction: entry.direction,
        amount: entry.amount.toFixed(2), statementBalanceAfter: entry.statementBalanceAfter, actor: entry.journal.createdByUserId ? "USER" : "SYSTEM",
      })),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
