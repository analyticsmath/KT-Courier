import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { RefundError } from "@/lib/refunds/errors";
import { readWalletStatementInTx } from "./wallet-statement.service";
import {
  ensureLedgerAccount,
  ensureLedgerAccountInTx,
  ensureWalletForOwner,
  ensureWalletForOwnerInTx,
} from "./wallet-account.service";

export function customerAccountPrefix(userId: string): string {
  return `CUSTOMER-${createHash("sha256").update(userId).digest("hex").slice(0, 24).toUpperCase()}`;
}

export async function ensureCustomerRefundWallet(customerUserId: string) {
  const customer = await prisma.user.findFirst({ where: { id: customerUserId, role: "CUSTOMER", status: "ACTIVE" }, select: { id: true } });
  if (!customer) throw new Error("Active customer is required for customer wallet provisioning.");
  const wallet = await ensureWalletForOwner({ ownerType: "CUSTOMER", ownerId: customerUserId, currency: "ZAR" });
  const prefix = customerAccountPrefix(customerUserId);
  // Each helper owns a serializable transaction. Keep a consistent order so
  // first-time provisioning never races its own ledger inserts. A concurrent
  // request can still reuse the canonical account through the helper's retry path.
  const available = await ensureLedgerAccount({ walletId: wallet.id, code: `${prefix}-WALLET-ZAR`, purpose: "CUSTOMER_WALLET_AVAILABLE", category: "LIABILITY", currency: "ZAR" });
  const reserved = await ensureLedgerAccount({ walletId: wallet.id, code: `${prefix}-WALLET-RESERVED-ZAR`, purpose: "HELD", category: "LIABILITY", currency: "ZAR" });
  const refundHeld = await ensureLedgerAccount({ walletId: wallet.id, code: `${prefix}-REFUND-HELD-ZAR`, purpose: "CUSTOMER_REFUND_HELD", category: "LIABILITY", currency: "ZAR" });
  return Object.freeze({ wallet, available, reserved, refundHeld });
}

export async function ensureCustomerWalletAccountsInTx(
  tx: Prisma.TransactionClient,
  customerUserId: string,
) {
  const wallet = await ensureWalletForOwnerInTx(tx, {
    ownerType: "CUSTOMER",
    ownerId: customerUserId,
    currency: "ZAR",
  });
  const prefix = customerAccountPrefix(customerUserId);
  const available = await ensureLedgerAccountInTx(tx, {
    walletId: wallet.id,
    code: `${prefix}-WALLET-ZAR`,
    purpose: "CUSTOMER_WALLET_AVAILABLE",
    category: "LIABILITY",
    currency: "ZAR",
  });
  const reserved = await ensureLedgerAccountInTx(tx, {
    walletId: wallet.id,
    code: `${prefix}-WALLET-RESERVED-ZAR`,
    purpose: "HELD",
    category: "LIABILITY",
    currency: "ZAR",
  });
  const refundHeld = await ensureLedgerAccountInTx(tx, {
    walletId: wallet.id,
    code: `${prefix}-REFUND-HELD-ZAR`,
    purpose: "CUSTOMER_REFUND_HELD",
    category: "LIABILITY",
    currency: "ZAR",
  });
  return Object.freeze({ wallet, available, reserved, refundHeld });
}

export async function getCustomerWalletSummary(customerUserId: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { ownerType_ownerId_currency: { ownerType: "CUSTOMER", ownerId: customerUserId, currency: "ZAR" } },
    select: {
      status: true,
      accounts: {
        where: { purpose: { in: ["CUSTOMER_WALLET_AVAILABLE", "HELD", "CUSTOMER_REFUND_HELD"] }, currency: "ZAR" },
        select: { purpose: true, category: true, status: true, allowNegative: true, ["currentBalance"]: true },
      },
    },
  });
  const available = wallet?.accounts.find((account) => account.purpose === "CUSTOMER_WALLET_AVAILABLE");
  const reserved = wallet?.accounts.find((account) => account.purpose === "HELD");
  const held = wallet?.accounts.find((account) => account.purpose === "CUSTOMER_REFUND_HELD");
  if (wallet && (
    wallet.status !== "ACTIVE"
    || (available && (available.category !== "LIABILITY" || available.status !== "ACTIVE" || available.allowNegative))
    || (reserved && (reserved.category !== "LIABILITY" || reserved.status !== "ACTIVE" || reserved.allowNegative))
    || (held && (held.category !== "LIABILITY" || held.status !== "ACTIVE" || held.allowNegative))
  )) throw new RefundError("REFUND_LEDGER_INCOHERENT", "Customer wallet accounts are not canonical.");
  return Object.freeze({
    currency: "ZAR" as const,
    availableBalance: available?.currentBalance.toFixed(2) ?? "0.00",
    reservedBalance: reserved?.currentBalance.toFixed(2) ?? "0.00",
    refundHeldBalance: held?.currentBalance.toFixed(2) ?? "0.00",
    // Loyalty conversion can post its available-credit liability before any
    // refund has ever created the separate held-refund account. Hiding this
    // wallet until a refund arrives would conceal real redeemed funds.
    provisioned: Boolean(wallet && (available || reserved || held)),
    readable: wallet?.status === "ACTIVE" && (!available || available.status === "ACTIVE"),
    spendingEnabled: true,
  });
}

export async function listCustomerWalletTransactions(customerUserId: string, input: Readonly<{ page: number; pageSize: number }>) {
  return prisma.$transaction(async tx => {
    const account = await tx.ledgerAccount.findFirst({
      where: { purpose: "CUSTOMER_WALLET_AVAILABLE", category: "LIABILITY", currency: "ZAR", status: "ACTIVE", allowNegative: false, wallet: { ownerType: "CUSTOMER", ownerId: customerUserId, status: "ACTIVE" } },
      select: { id: true, currentBalance: true },
    });
    const statement = await readWalletStatementInTx(tx, account, input);
    return Object.freeze({
      data: Object.freeze(statement.data.map((entry) => {
        const meta = entry.journal.metadata && typeof entry.journal.metadata === "object" && !Array.isArray(entry.journal.metadata)
          ? (entry.journal.metadata as Record<string, unknown>)
          : {};
        const orderReference = typeof meta.orderReference === "string"
          ? meta.orderReference
          : typeof meta.checkoutReference === "string"
            ? meta.checkoutReference
            : entry.journal.correlationId ?? null;
        return Object.freeze({
          journalReference: entry.journal.reference,
          type: entry.journal.type,
          direction: entry.direction,
          amount: entry.amount.toFixed(2),
          statementBalanceAfter: entry.statementBalanceAfter,
          currency: "ZAR" as const,
          description: entry.journal.memo,
          refundReference: entry.journal.correlationId,
          orderReference,
          sourceReference: entry.journal.sourceReference ?? null,
          actorType: entry.journal.createdByUserId ? "USER" as const : "SYSTEM" as const,
          postedAt: entry.journal.postedAt.toISOString(),
        });
      })),
      pagination: Object.freeze(statement.pagination),
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
