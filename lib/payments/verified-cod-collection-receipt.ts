import type { CashOnDelivery, Prisma } from "@prisma/client";
import { platformFundsHeldCodeForIsolation, platformWalletOwnerIdForIsolation } from "@/lib/qa-acceptance/ledger";

export type CodCollectionEvidence = Pick<CashOnDelivery,
  "status" | "publicReference" | "cashObligation" | "cashCollected" |
  "collectorDriverId" | "collectionOperationId" | "collectionJournalId" | "collectedAt"
>;

/** A recorded amount is not proof of custody. Verify the actual balanced,
 * unreversed collection journal, its exact driver, and the commercial/QA lane. */
export async function verifiedCodCollectionReceipt(
  tx: Pick<Prisma.TransactionClient, "ledgerJournal">,
  cod: CodCollectionEvidence,
  isQaIsolated: boolean,
): Promise<{ journalId: string; amount: Prisma.Decimal } | null> {
  const { collectorDriverId, collectionOperationId, collectionJournalId, cashObligation, cashCollected } = cod;
  if (!["COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status) ||
      !collectorDriverId || !collectionOperationId || !collectionJournalId || !cod.collectedAt ||
      !cashCollected.greaterThan(0) || !cashCollected.equals(cashObligation)) return null;

  const journal = await tx.ledgerJournal.findUnique({
    where: { id: collectionJournalId },
    include: { entries: { include: { account: { include: { wallet: true } } } }, reversalJournal: { select: { id: true } } },
  });
  if (!journal || journal.id !== collectionJournalId || journal.reversalJournal || journal.reversalOfJournalId ||
      journal.type !== "GENERAL" || journal.currency !== "ZAR" ||
      journal.idempotencyKey !== `cod-collect:${collectionOperationId}` ||
      journal.sourceReference !== `cod:${cod.publicReference}:collection`.toUpperCase() ||
      journal.correlationId !== cod.publicReference || journal.entries.length !== 2 ||
      !journal.totalDebits.equals(cashCollected) || !journal.totalCredits.equals(cashCollected)) return null;

  const driverCode = `DRIVER-COD-CASH-${collectorDriverId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`;
  const matching = journal.entries.filter(entry =>
    entry.amount.equals(cashCollected) && entry.account.currency === "ZAR" &&
    entry.account.wallet.isQaIsolated === isQaIsolated,
  );
  const debit = matching.filter(entry => entry.direction === "DEBIT" &&
    entry.lineCode === "DRIVER_CASH_CUSTODY" && entry.account.code === driverCode &&
    entry.account.purpose === "CASH_CLEARING" && entry.account.category === "ASSET" &&
    entry.account.wallet.ownerType === "DRIVER" && entry.account.wallet.ownerId === collectorDriverId);
  const credit = matching.filter(entry => entry.direction === "CREDIT" &&
    entry.lineCode === "CUSTOMER_FUNDS_HELD" && entry.account.code === platformFundsHeldCodeForIsolation(isQaIsolated) &&
    entry.account.purpose === "HELD" && entry.account.category === "LIABILITY" &&
    entry.account.wallet.ownerType === "PLATFORM" && entry.account.wallet.ownerId === platformWalletOwnerIdForIsolation(isQaIsolated));

  return debit.length === 1 && credit.length === 1 ? { journalId: journal.id, amount: cashCollected } : null;
}
