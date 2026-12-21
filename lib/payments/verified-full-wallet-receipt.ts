import { Prisma } from "@prisma/client";
import { platformFundsHeldCodeForIsolation, platformWalletOwnerIdForIsolation } from "@/lib/qa-acceptance/ledger";

type WalletPayment = Readonly<{
  publicReference: string;
  subjectType: string;
  provider: string | null;
  status: string;
  currency: string;
  amount: Prisma.Decimal;
  metadata: unknown;
  creationIdempotencyKey: string;
  successLedgerJournalId: string | null;
  isQaAcceptance: boolean;
}>;

type WalletSubject = Readonly<{
  id: string;
  reference: string;
  ownerType: "CUSTOMER" | "STORE";
  ownerId: string;
}>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function matchesAmount(value: unknown, amount: Prisma.Decimal): boolean {
  return typeof value === "string" && /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value) && amount.eq(value);
}

/** A MANUAL payment is wallet-funded only when the exact direct-consumption
 * posting belongs to this payment, original subject and canonical wallet.
 * Unlike split payments, its amount is wallet money, not provider capture. */
export async function verifiedFullWalletReceipt(
  tx: Pick<Prisma.TransactionClient, "ledgerJournal">,
  payment: WalletPayment,
  subject: WalletSubject,
): Promise<boolean> {
  const meta = record(payment.metadata);
  const { amount } = payment;
  if (payment.provider !== "MANUAL" || payment.status !== "SUCCEEDED" || payment.currency !== "ZAR" ||
      !["COURIER_ORDER", "MARKETPLACE_CHECKOUT"].includes(payment.subjectType) ||
      !amount.gt(0) || !payment.successLedgerJournalId || !payment.creationIdempotencyKey ||
      meta.walletSettled !== true || meta.walletSplit === true ||
      meta.walletJournalId !== payment.successLedgerJournalId || !matchesAmount(meta.walletAmount, amount) ||
      meta.walletOwnerType !== subject.ownerType || meta.walletOwnerId !== subject.ownerId) return false;
  const journal = await tx.ledgerJournal.findUnique({
    where: { id: payment.successLedgerJournalId },
    include: { entries: { include: { account: { include: { wallet: true } } } }, reversalJournal: { select: { id: true } } },
  });
  const evidence = record(journal?.metadata);
  if (!journal || journal.type !== "ACCOUNT_TRANSFER" || journal.currency !== "ZAR" ||
      journal.idempotencyKey !== `wallet-consume:${payment.creationIdempotencyKey}` ||
      journal.correlationId !== payment.publicReference ||
      journal.sourceReference?.toUpperCase() !== `WALLET_CONSUME:${subject.reference}`.toUpperCase() ||
      journal.reversalOfJournalId || journal.reversalJournal || journal.entries.length !== 2 ||
      !journal.totalDebits.eq(amount) || !journal.totalCredits.eq(amount) ||
      evidence.category !== "WALLET_SPEND_CONSUMPTION" || evidence.fromReserved !== false ||
      evidence.operationId !== payment.creationIdempotencyKey || evidence.subjectType !== payment.subjectType ||
      evidence.subjectId !== subject.id || evidence.subjectReference !== subject.reference ||
      !matchesAmount(evidence.amount, amount) || evidence.ownerType !== subject.ownerType ||
      evidence.ownerId !== subject.ownerId) return false;
  const expectedPurpose = subject.ownerType === "CUSTOMER" ? "CUSTOMER_WALLET_AVAILABLE" : "STORE_REFERRAL_WALLET_AVAILABLE";
  const qa = payment.isQaAcceptance;
  const entries = journal.entries.filter(e => e.amount.eq(amount) && e.account.category === "LIABILITY" &&
    e.account.currency === "ZAR" && e.account.wallet.isQaIsolated === qa);
  return entries.some(e => e.direction === "DEBIT" && e.account.purpose === expectedPurpose &&
    e.account.wallet.ownerType === subject.ownerType && e.account.wallet.ownerId === subject.ownerId) &&
    entries.some(e => e.direction === "CREDIT" && e.account.purpose === "HELD" &&
      e.account.code === platformFundsHeldCodeForIsolation(qa) &&
      e.account.wallet.ownerType === "PLATFORM" && e.account.wallet.ownerId === platformWalletOwnerIdForIsolation(qa));
}
