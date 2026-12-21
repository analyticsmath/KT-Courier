import { Prisma } from "@prisma/client";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { releaseWalletSpendWithinTransaction } from "@/lib/services/wallet-spending.service";

const terminalFailures = ["FAILED", "CANCELLED", "EXPIRED"];
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function invalid(): never {
  throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Wallet or payment evidence requires reconciliation before this reservation can be released.");
}

/** Called only inside the serializable reservation-release transaction, with checkout,
 * reservation and payment already locked. Never release against caller-supplied evidence. */
export async function releaseMarketplaceWalletReservationInTx(tx: Prisma.TransactionClient, checkoutId: string, reason: string): Promise<void> {
  const checkout = await tx.marketplaceCheckout.findUnique({
    where: { id: checkoutId },
    select: { id: true, customerUserId: true, publicReference: true, payment: { include: { attempts: { select: { status: true } } } } },
  });
  if (!checkout) invalid();
  const payment = checkout.payment;
  if (!payment) return;
  if (!terminalFailures.includes(payment.status) || payment.attempts.some(attempt => !terminalFailures.includes(attempt.status))) invalid();
  const meta = record(payment.metadata);
  if (meta.walletSplit !== true) return;
  if (!checkout.customerUserId || payment.userId !== checkout.customerUserId ||
      meta.walletOwnerType !== "CUSTOMER" || meta.walletOwnerId !== checkout.customerUserId ||
      typeof meta.walletAmount !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(meta.walletAmount) ||
      typeof meta.walletReserveJournalId !== "string" ||
      meta.walletReserveOperationId !== payment.creationIdempotencyKey) invalid();

  const amount = new Prisma.Decimal(meta.walletAmount);
  if (!amount.gt(0)) invalid();
  const operationId = payment.creationIdempotencyKey;
  const include = { entries: { include: { account: { include: { wallet: true } } } }, reversalJournal: { select: { id: true } } } as const;
  const reservation = await tx.ledgerJournal.findUnique({ where: { id: meta.walletReserveJournalId }, include });
  const matches = (journal: NonNullable<typeof reservation>, category: string) => {
    const evidence = record(journal.metadata);
    const isRelease = category === "WALLET_SPEND_RELEASE";
    const matching = journal.entries.filter(entry => entry.amount.eq(amount) && entry.account.category === "LIABILITY" && entry.account.currency === "ZAR" && entry.account.wallet.ownerType === "CUSTOMER" && entry.account.wallet.ownerId === checkout.customerUserId && entry.account.wallet.isQaIsolated === Boolean(payment.isQaAcceptance));
    return journal.currency === "ZAR" && journal.type === "ACCOUNT_TRANSFER" && !journal.reversalOfJournalId && !journal.reversalJournal && journal.entries.length === 2 &&
      matching.some(entry => entry.direction === "DEBIT" && entry.account.purpose === (isRelease ? "HELD" : "CUSTOMER_WALLET_AVAILABLE")) &&
      matching.some(entry => entry.direction === "CREDIT" && entry.account.purpose === (isRelease ? "CUSTOMER_WALLET_AVAILABLE" : "HELD")) &&
      journal.totalDebits.eq(amount) && journal.totalCredits.eq(amount) &&
      evidence.category === category && evidence.ownerType === "CUSTOMER" &&
      evidence.ownerId === checkout.customerUserId && evidence.subjectType === "MARKETPLACE_CHECKOUT" &&
      evidence.subjectId === checkout.id && evidence.subjectReference === checkout.publicReference &&
      typeof evidence.amount === "string" && new Prisma.Decimal(evidence.amount).eq(amount);
  };
  if (!reservation || reservation.idempotencyKey !== `wallet-reserve:${operationId}` ||
      reservation.sourceReference !== `WALLET_RESERVE:${checkout.publicReference}`.toUpperCase() ||
      !matches(reservation, "WALLET_SPEND_RESERVATION")) invalid();

  // A previous consumption or a mismatched historic receipt needs independent
  // reconciliation, not another debit against the pooled wallet reserve.
  const consumed = await tx.ledgerJournal.findUnique({ where: { idempotencyKey: `wallet-consume:paystack:wallet-consume:${payment.publicReference}` } });
  if (consumed) invalid();
  const existing = await tx.ledgerJournal.findUnique({ where: { sourceReference: `WALLET_RELEASE:${checkout.publicReference}`.toUpperCase() }, include });
  const keyedRelease = await tx.ledgerJournal.findUnique({ where: { idempotencyKey: `wallet-release:${operationId}` } });
  if ((existing && !matches(existing, "WALLET_SPEND_RELEASE")) || (keyedRelease && keyedRelease.id !== existing?.id)) invalid();
  const released = existing ? { journalId: existing.id } : await releaseWalletSpendWithinTransaction(tx, {
    owner: { ownerType: "CUSTOMER", ownerId: checkout.customerUserId },
    amount: meta.walletAmount,
    operationId,
    subject: { subjectType: "MARKETPLACE_CHECKOUT", subjectId: checkout.id, subjectReference: checkout.publicReference },
    reason,
  });
  await tx.payment.update({
    where: { id: payment.id },
    data: { metadata: { ...meta, walletReservationReleased: true, walletReleaseJournalId: released.journalId, walletReleasedAt: new Date().toISOString() } as Prisma.InputJsonValue, version: { increment: 1 } },
  });
}
