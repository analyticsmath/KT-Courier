import { Prisma } from "@prisma/client";
import { platformFundsHeldCodeForIsolation } from "@/lib/qa-acceptance/ledger";

type SplitPayment = {
  publicReference: string;
  subjectType: string;
  orderId?: string | null;
  marketplaceCheckoutId?: string | null;
  metadata?: unknown;
  isQaAcceptance?: boolean;
  provider?: string | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A wallet reservation or a metadata amount alone is not funding. Only the
 * immutable, unreversed consumption posting for this exact payment qualifies. */
export async function verifiedSplitWalletReceipt(tx: Pick<Prisma.TransactionClient, "ledgerJournal">, payment: SplitPayment): Promise<{ amount: Prisma.Decimal; journalId: string } | null> {
  const meta = record(payment.metadata);
  if (meta.walletSplit !== true) return null;
  const invalid = () => new Error("Split payment has no matching verified wallet consumption receipt.");
  const subjectId = payment.subjectType === "COURIER_ORDER" ? payment.orderId :
    payment.subjectType === "MARKETPLACE_CHECKOUT" ? payment.marketplaceCheckoutId : null;
  if (!subjectId || payment.provider !== "PAYSTACK" || typeof meta.walletAmount !== "string" ||
      !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(meta.walletAmount) ||
      !["CUSTOMER", "STORE"].includes(String(meta.walletOwnerType)) ||
      typeof meta.walletOwnerId !== "string" || !meta.walletOwnerId) throw invalid();
  const amount = new Prisma.Decimal(meta.walletAmount);
  if (!amount.gt(0)) throw invalid();
  const journal = await tx.ledgerJournal.findUnique({
    where: { idempotencyKey: `wallet-consume:paystack:wallet-consume:${payment.publicReference}` },
    include: { entries: { include: { account: { include: { wallet: true } } } }, reversalJournal: { select: { id: true } } },
  });
  const evidence = record(journal?.metadata);
  const qa = Boolean(payment.isQaAcceptance);
  if (!journal || journal.type !== "ACCOUNT_TRANSFER" || journal.currency !== "ZAR" ||
      journal.sourceReference?.toUpperCase() !== `WALLET_CONSUME:${payment.publicReference}`.toUpperCase() ||
      journal.reversalJournal || journal.reversalOfJournalId || journal.entries.length !== 2 ||
      !journal.totalDebits.equals(amount) || !journal.totalCredits.equals(amount) ||
      evidence.category !== "WALLET_SPEND_CONSUMPTION" || evidence.fromReserved !== true ||
      evidence.subjectType !== payment.subjectType || evidence.subjectId !== subjectId ||
      evidence.subjectReference !== payment.publicReference || evidence.amount !== amount.toFixed(2) ||
      evidence.ownerType !== meta.walletOwnerType || evidence.ownerId !== meta.walletOwnerId) throw invalid();
  const matching = journal.entries.filter(e => e.amount.equals(amount) && e.account.purpose === "HELD" &&
    e.account.category === "LIABILITY" && e.account.currency === "ZAR" && e.account.wallet.isQaIsolated === qa);
  if (!matching.some(e => e.direction === "DEBIT" && e.account.wallet.ownerType === meta.walletOwnerType && e.account.wallet.ownerId === meta.walletOwnerId) ||
      !matching.some(e => e.direction === "CREDIT" && e.account.code === platformFundsHeldCodeForIsolation(qa))) throw invalid();
  return { amount, journalId: journal.id };
}

export async function verifiedSplitWalletAmount(tx: Pick<Prisma.TransactionClient, "ledgerJournal">, payment: SplitPayment): Promise<Prisma.Decimal> {
  return (await verifiedSplitWalletReceipt(tx, payment))?.amount ?? new Prisma.Decimal(0);
}
