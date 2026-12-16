import { Prisma } from "@prisma/client";
import { verifiedSplitWalletAmount } from "@/lib/payments/verified-split-wallet-receipt";
import { MarketplaceCheckoutError } from "./errors";
import { isCanonicalExternalPaymentReceipt } from "@/lib/payments/canonical-external-receipt";

/** Provider status alone is insufficient: the same verified receipt must credit
 * the platform's held funds for precisely the digital allocation. */
export function assertMarketplaceDigitalReceipt(payment: unknown, required: string): void {
  const p = payment as {
    status?: string; amount?: Prisma.Decimal; currency?: string; subjectType?: string; provider?: string | null; metadata?: unknown; isQaAcceptance?: boolean;
    successfulAttempt?: { id?: string; status?: string; amount?: Prisma.Decimal; providerReference?: string | null } | null;
    successWebhookEvent?: { processingStatus?: string; signatureVerified?: boolean; merchantVerified?: boolean; amountVerified?: boolean; providerDataVerified?: boolean } | null;
    successLedgerJournal?: { type?: string; currency?: string; totalDebits?: Prisma.Decimal; totalCredits?: Prisma.Decimal; entries?: { direction: string; amount: Prisma.Decimal; account: { code: string; purpose: string; category: string } }[] } | null;
  } | null;
  const r = p?.successLedgerJournal, w = p?.successWebhookEvent;
  const expected = new Prisma.Decimal(required);
  if (!p || p.subjectType !== "MARKETPLACE_CHECKOUT" || p.status !== "SUCCEEDED" || p.currency !== "ZAR") {
    throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
  }
  const isQa = Boolean(p.isQaAcceptance);
  const expectedHeldCode = isQa ? "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR" : "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR";
  if (p.provider === "MANUAL") {
    if (!p.amount?.equals(expected) || r?.type !== "ACCOUNT_TRANSFER" || r.currency !== "ZAR" || !r.totalDebits?.equals(expected) || !r.totalCredits?.equals(expected)) {
      throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
    }
    const creditedHeld = r?.entries?.find(e => e.direction === "CREDIT" && e.amount.equals(expected) && e.account.purpose === "HELD" && e.account.code === expectedHeldCode);
    const debitedWallet = r?.entries?.find(e => e.direction === "DEBIT" && e.amount.equals(expected) && e.account.category === "LIABILITY");
    if (!creditedHeld || !debitedWallet) {
      throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Wallet digital receipt does not credit platform held funds from customer wallet.");
    }
    return;
  }
  const meta = p.metadata && typeof p.metadata === "object" ? (p.metadata as Record<string, unknown>) : null;
  const walletAmountStr = meta?.walletSplit === true && typeof meta.walletAmount === "string" && /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(meta.walletAmount) ? meta.walletAmount : null;
  if (meta?.walletSplit === true && (!walletAmountStr || !new Prisma.Decimal(walletAmountStr).gt(0))) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Invalid split wallet funding.");
  const walletAmount = walletAmountStr ? new Prisma.Decimal(walletAmountStr) : new Prisma.Decimal(0);
  const totalDigital = p.amount ? p.amount.add(walletAmount) : new Prisma.Decimal(0);
  if (!totalDigital.equals(expected)) {
    throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
  }
  const funded = r?.entries && isCanonicalExternalPaymentReceipt({ amount: p.amount!, isQaIsolated: isQa, entries: r.entries });
  const webhookVerified = Boolean(w && w.processingStatus === "APPLIED" && w.signatureVerified && w.merchantVerified && w.amountVerified && w.providerDataVerified);
  const verifyApiVerified = p.provider === "PAYSTACK" && meta?.verifiedVia === "PAYSTACK_VERIFY_API" && Boolean(p.successfulAttempt?.providerReference);
  if (p.successfulAttempt?.status !== "SUCCEEDED" || (!webhookVerified && !verifyApiVerified) || r?.type !== "EXTERNAL_PAYMENT_RECEIPT" || r.currency !== "ZAR" || !r.totalDebits?.equals(p.amount!) || !r.totalCredits?.equals(p.amount!) || !funded) {
    throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
  }
}
/** Returns total verified digital funding, not just the external provider portion. */
export async function assertMarketplaceDigitalFunding(tx: Pick<Prisma.TransactionClient, "ledgerJournal">, payment: unknown, required?: string): Promise<Prisma.Decimal> {
  const p = payment as Parameters<typeof verifiedSplitWalletAmount>[1] & { amount: Prisma.Decimal };
  if (!p?.amount) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Missing digital payment.");
  let wallet: Prisma.Decimal;
  try { wallet = await verifiedSplitWalletAmount(tx, p); }
  catch { throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Split payment has no matching verified wallet consumption receipt."); }
  const funded = p.amount.add(wallet);
  if (required !== undefined && !funded.equals(required)) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Digital funding differs from the accepted total.");
  assertMarketplaceDigitalReceipt(payment, funded.toFixed(2));
  return funded;
}

export const marketplaceDigitalReceiptInclude = {
  successfulAttempt: true,
  successWebhookEvent: true,
  successLedgerJournal: { include: { entries: { include: { account: true } } } },
} as const;

export type MarketplaceCashFunding = Readonly<{ publicReference: string; isQaAcceptance?: boolean; collectorDriverId: string | null; cashCollected: Prisma.Decimal; cashReconciled: Prisma.Decimal; collectionJournalId: string | null; reconciliationJournalId: string | null }>;
/** Receipt pointers must identify the actual two custody postings, not merely
 * non-null IDs. Cash remains a separate funding source from provider receipts. */
export async function assertMarketplaceCashJournals(tx: Pick<Prisma.TransactionClient, "ledgerJournal">, cod: MarketplaceCashFunding): Promise<void> {
  const ids = [cod.collectionJournalId, cod.reconciliationJournalId].filter((id): id is string => Boolean(id));
  const rows = await tx.ledgerJournal.findMany({ where: { id: { in: ids } }, include: { entries: { include: { account: true } } } });
  const collection = rows.find(r => r.id === cod.collectionJournalId), reconciliation = rows.find(r => r.id === cod.reconciliationJournalId);
  const driverCode = `DRIVER-COD-CASH-${cod.collectorDriverId?.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`;
  const expectedHeldCode = cod.isQaAcceptance ? "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR" : "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR";
  const expectedCashCode = cod.isQaAcceptance ? "PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR" : "PLATFORM-CASH-CLEARING-ZAR";
  const entry = (journal: typeof collection, code: string, direction: string, amount: Prisma.Decimal) => journal?.entries.filter(e => e.account.code === code && e.direction === direction && e.amount.equals(amount)).length === 1;
  const matchesRef = (actual: string | null | undefined, expected: string) =>
    typeof actual === "string" && actual.toUpperCase() === expected.toUpperCase();
  const validCollection = Boolean(
    collection && collection.type === "GENERAL" && collection.currency === "ZAR" && collection.entries.length === 2
    && collection.totalDebits.equals(cod.cashCollected) && collection.totalCredits.equals(cod.cashCollected)
    && matchesRef(collection.sourceReference, `cod:${cod.publicReference}:collection`)
    && entry(collection, driverCode, "DEBIT", cod.cashCollected) && entry(collection, expectedHeldCode, "CREDIT", cod.cashCollected),
  );
  const validTranche = (j: NonNullable<typeof collection>, expectedSource: string | null) =>
    j.type === "GENERAL" && j.currency === "ZAR" && j.entries.length === 2
    && j.totalDebits.gt(0) && j.totalDebits.equals(j.totalCredits)
    && (expectedSource === null || matchesRef(j.sourceReference, expectedSource))
    && entry(j, driverCode, "CREDIT", j.totalDebits) && entry(j, expectedCashCode, "DEBIT", j.totalDebits);
  let validReconciliation = Boolean(
    reconciliation && cod.cashReconciled.equals(cod.cashCollected) && validTranche(reconciliation, `cod:${cod.publicReference}:reconciliation`),
  );
  if (validReconciliation && reconciliation && !reconciliation.totalDebits.equals(cod.cashCollected)) {
    const partials = await tx.ledgerJournal.findMany({
      where: {
        correlationId: cod.publicReference,
        sourceReference: { startsWith: `COD:${cod.publicReference}:PARTIAL-RECONCILIATION:`, mode: "insensitive" },
        id: { not: reconciliation.id },
      },
      include: { entries: { include: { account: true } } },
    });
    const tranches = [...partials, reconciliation];
    const total = tranches.reduce((sum, j) => sum.plus(j.totalDebits), new Prisma.Decimal(0));
    validReconciliation = tranches.every(j => validTranche(j, null)) && total.equals(cod.cashCollected);
  }
  if (ids.length !== 2 || !cod.collectorDriverId || !collection || !reconciliation || rows.length !== 2 || !validCollection || !validReconciliation) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Cash settlement receipt journals do not match the original driver custody and bank remittance.");
}
