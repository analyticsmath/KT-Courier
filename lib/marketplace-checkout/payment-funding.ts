import { Prisma } from "@prisma/client";
import { platformCodShortageCodeForIsolation } from "@/lib/qa-acceptance/ledger";
import { verifiedSplitWalletAmount } from "@/lib/payments/verified-split-wallet-receipt";
import { MarketplaceCheckoutError } from "./errors";
import { matchesMarketplaceVerifyFundingReceipt, recoveredPaymentReceiptInclude } from "@/lib/payments/verified-parcel-receipt";
import { verifiedFullWalletReceipt } from "@/lib/payments/verified-full-wallet-receipt";
import { isBoundCourierExternalReceipt, isCanonicalExternalPaymentReceipt } from "@/lib/payments/canonical-external-receipt";

/** Provider status alone is insufficient: the same verified receipt must credit
 * the platform's held funds for precisely the digital allocation. */
export function assertMarketplaceDigitalReceipt(payment: unknown, required: string): void {
  const p = payment as {
    id?: string; publicReference?: string; status?: string; amount?: Prisma.Decimal; currency?: string; subjectType?: string; provider?: string | null; metadata?: unknown; isQaAcceptance?: boolean; qaAcceptanceRunId?: string | null;
    successfulAttemptId?: string | null; successLedgerJournalId?: string | null;
    successfulAttempt?: { id?: string; paymentId?: string; status?: string; amount?: Prisma.Decimal; currency?: string; provider?: string; providerEnvironment?: string | null; merchantReference?: string; providerReference?: string | null } | null;
    successWebhookEventId?: string | null;
    successWebhookEvent?: { id?: string; paymentId?: string | null; attemptId?: string | null; ledgerJournalId?: string | null; provider?: string; environment?: string; merchantReference?: string; normalizedStatus?: string; processingStatus?: string; sourceAddressVerified?: boolean; signatureVerified?: boolean; merchantVerified?: boolean; amountVerified?: boolean; providerDataVerified?: boolean } | null;
    successLedgerJournal?: { id?: string; correlationId?: string | null; reversalOfJournalId?: string | null; reversalJournal?: { id: string } | null; type?: string; currency?: string; totalDebits?: Prisma.Decimal; totalCredits?: Prisma.Decimal; entries?: { direction: string; amount: Prisma.Decimal; account: { code: string; purpose: string; category: string } }[] } | null;
  } | null;
  const r = p?.successLedgerJournal, w = p?.successWebhookEvent;
  const expected = new Prisma.Decimal(required);
  if (!p || p.subjectType !== "MARKETPLACE_CHECKOUT" || p.status !== "SUCCEEDED" || p.currency !== "ZAR") {
    throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
  }
  if (r?.reversalOfJournalId || r?.reversalJournal) {
    throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "The marketplace funding receipt has been reversed.");
  }
  const isQa = Boolean(p.isQaAcceptance);
  const expectedHeldCode = isQa ? "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR" : "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR";
  if (p.provider === "MANUAL") {
    if (!expected.gt(0) || !p.amount?.equals(expected) || r?.entries?.length !== 2 || r?.type !== "ACCOUNT_TRANSFER" || r.currency !== "ZAR" || !r.totalDebits?.equals(expected) || !r.totalCredits?.equals(expected)) {
      throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
    }
    const creditedHeld = r?.entries?.find(e => e.direction === "CREDIT" && e.amount.equals(expected) && e.account.purpose === "HELD" && e.account.category === "LIABILITY" && e.account.code === expectedHeldCode);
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
  const attempt = p.successfulAttempt;
  // A signed event is evidence only for its own captured payment/attempt and
  // immutable receipt. Even a fully verified event from another checkout
  // must not release inventory or create a vendor settlement.
  const webhookVerified = Boolean(w && p.id && p.successfulAttemptId && p.successWebhookEventId && p.successLedgerJournalId &&
    p.publicReference && r?.id === p.successLedgerJournalId && r.correlationId === p.publicReference &&
    attempt?.id === p.successfulAttemptId && attempt.paymentId === p.id && attempt.provider === p.provider &&
    attempt.currency === p.currency && attempt.amount?.eq(p.amount!) && attempt.merchantReference &&
    w.id === p.successWebhookEventId && w.paymentId === p.id && w.attemptId === attempt.id &&
    w.ledgerJournalId === r.id && w.provider === attempt.provider && w.merchantReference === attempt.merchantReference &&
    w.environment && w.environment === attempt.providerEnvironment &&
    (process.env.KT_DATABASE_CLASSIFICATION !== "production" || (isQa ? w.environment === "SANDBOX" : w.environment === "PRODUCTION")) &&
    isQa === Boolean(p.qaAcceptanceRunId) && w.normalizedStatus === "COMPLETE" && w.processingStatus === "APPLIED" &&
    w.sourceAddressVerified && w.signatureVerified && w.merchantVerified && w.amountVerified && w.providerDataVerified);
  const verifyApiVerified = !w && !p.successWebhookEventId && matchesMarketplaceVerifyFundingReceipt(payment);
  if (p.successfulAttempt?.status !== "SUCCEEDED" || (!webhookVerified && !verifyApiVerified) || r?.type !== "EXTERNAL_PAYMENT_RECEIPT" || r.currency !== "ZAR" || !r.totalDebits?.equals(p.amount!) || !r.totalCredits?.equals(p.amount!) || !funded) {
    throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt is required for this marketplace payment plan.");
  }
}
/** Returns total verified digital funding, not just the external provider portion. */
export async function assertMarketplaceDigitalFunding(tx: Pick<Prisma.TransactionClient, "ledgerJournal" | "marketplaceCheckout">, payment: unknown, required?: string): Promise<Prisma.Decimal> {
  type PersistedPayment = Parameters<typeof verifiedFullWalletReceipt>[1] & Parameters<typeof verifiedSplitWalletAmount>[1] & Parameters<typeof isBoundCourierExternalReceipt>[0];
  const p = payment as PersistedPayment | null;
  const invalid = () => new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A source-bound verified digital receipt must belong to the original marketplace checkout.");
  if (!p?.amount || p.subjectType !== "MARKETPLACE_CHECKOUT" || !p.marketplaceCheckoutId) throw invalid();
  const meta = p.metadata && typeof p.metadata === "object" && !Array.isArray(p.metadata) ? p.metadata as Record<string, unknown> : {};
  if (p.provider === "MANUAL" || meta.walletSplit === true) {
    const checkout = await tx.marketplaceCheckout.findUnique({ where: { id: p.marketplaceCheckoutId }, select: {
      id: true, publicReference: true, customerUserId: true, isQaAcceptance: true,
    } });
    if (!checkout?.customerUserId || Boolean(checkout.isQaAcceptance) !== Boolean(p.isQaAcceptance) ||
        meta.walletOwnerType !== "CUSTOMER" || meta.walletOwnerId !== checkout.customerUserId) throw invalid();
    if (p.provider === "MANUAL" && !await verifiedFullWalletReceipt(tx, p, {
      id: checkout.id, reference: checkout.publicReference, ownerType: "CUSTOMER", ownerId: checkout.customerUserId,
    }).catch(() => false)) throw invalid();
  }
  if (p.provider !== "MANUAL" && !isBoundCourierExternalReceipt(p)) throw invalid();
  let wallet: Prisma.Decimal;
  try { wallet = await verifiedSplitWalletAmount(tx, p); }
  catch { throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Split payment has no matching verified wallet consumption receipt."); }
  const funded = p.amount.add(wallet);
  if (required !== undefined && !funded.equals(required)) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Digital funding differs from the accepted total.");
  assertMarketplaceDigitalReceipt(payment, funded.toFixed(2));
  return funded;
}

export const marketplaceDigitalReceiptInclude = {
  ...recoveredPaymentReceiptInclude,
  successWebhookEvent: true,
  successLedgerJournal: { include: { entries: { include: { account: true } }, reversalJournal: { select: { id: true } } } },
} as const;

export type MarketplaceCashFunding = Readonly<{ publicReference: string; isQaAcceptance?: boolean; collectorDriverId: string | null; cashCollected: Prisma.Decimal; cashReconciled: Prisma.Decimal; collectionJournalId: string | null; reconciliationJournalId: string | null; suspenseJournalId?: string | null; adjustmentJournalId?: string | null }>;
/** Receipt pointers must identify the actual two custody postings, not merely
 * non-null IDs. Cash remains a separate funding source from provider receipts. */
export async function assertMarketplaceCashJournals(tx: Pick<Prisma.TransactionClient, "ledgerJournal">, cod: MarketplaceCashFunding): Promise<void> {
  const ids = [cod.collectionJournalId, cod.reconciliationJournalId, ...(cod.suspenseJournalId ? [cod.suspenseJournalId] : [])].filter((id): id is string => Boolean(id));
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
  // A recovered shortage has two terminal journals: original custody-to-
  // suspense (with any actual bank receipt), then verified suspense-to-bank.
  // Write-offs cannot masquerade as actual remittance.
  if (cod.suspenseJournalId) {
    const suspense = rows.find(r => r.id === cod.suspenseJournalId);
    const shortageCode = platformCodShortageCodeForIsolation(Boolean(cod.isQaAcceptance));
    const recovery = reconciliation;
    const invalid = () => new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Recovered cash settlement requires matching bank and suspense journals.");
    if (!validCollection || !suspense || !recovery || ids.length !== 3 || rows.length !== 3 ||
        recovery.id !== cod.adjustmentJournalId || !cod.cashReconciled.equals(cod.cashCollected) ||
        !matchesRef(suspense.sourceReference, `cod:${cod.publicReference}:reconciliation`) ||
        !matchesRef(recovery.sourceReference, `cod:${cod.publicReference}:adjustment`) ||
        suspense.type !== "GENERAL" || recovery.type !== "GENERAL" || suspense.currency !== "ZAR" || recovery.currency !== "ZAR" ||
        !suspense.totalDebits.equals(suspense.totalCredits) || !recovery.totalDebits.equals(recovery.totalCredits) ||
        suspense.reversalOfJournalId || recovery.reversalOfJournalId ||
        !recovery.totalDebits.gt(0) || recovery.entries.length !== 2 ||
        !entry(recovery, expectedCashCode, "DEBIT", recovery.totalDebits) ||
        !entry(recovery, shortageCode, "CREDIT", recovery.totalDebits) ||
        !entry(suspense, shortageCode, "DEBIT", recovery.totalDebits) ||
        !entry(suspense, driverCode, "CREDIT", suspense.totalCredits)) throw invalid();
    const initialCash = suspense.totalDebits.sub(recovery.totalDebits);
    if (initialCash.isNegative() || suspense.entries.length !== (initialCash.isZero() ? 2 : 3) ||
        (!initialCash.isZero() && !entry(suspense, expectedCashCode, "DEBIT", initialCash))) throw invalid();
    const partials = await tx.ledgerJournal.findMany({
      where: { correlationId: cod.publicReference, sourceReference: { startsWith: `COD:${cod.publicReference}:PARTIAL-RECONCILIATION:`, mode: "insensitive" }, id: { notIn: ids } },
      include: { entries: { include: { account: true } } },
    });
    if (!partials.every(j => validTranche(j, null)) ||
        !partials.reduce((sum, j) => sum.plus(j.totalDebits), suspense.totalDebits).equals(cod.cashCollected)) throw invalid();
    const reversed = await tx.ledgerJournal.findFirst({ where: { reversalOfJournalId: { in: [...ids, ...partials.map(j => j.id)] } }, select: { id: true } });
    if (reversed) throw invalid();
    return;
  }
  let remittanceJournalIds = [...ids];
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
    remittanceJournalIds = [...ids, ...partials.map(j => j.id)];
    const total = tranches.reduce((sum, j) => sum.plus(j.totalDebits), new Prisma.Decimal(0));
    validReconciliation = tranches.every(j => validTranche(j, null)) && total.equals(cod.cashCollected);
  }
  if (ids.length !== 2 || !cod.collectorDriverId || !collection || !reconciliation || rows.length !== 2 || !validCollection || !validReconciliation) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Cash settlement receipt journals do not match the original driver custody and bank remittance.");
  if (rows.some(j => j.reversalOfJournalId) || await tx.ledgerJournal.findFirst({
    where: { reversalOfJournalId: { in: remittanceJournalIds } }, select: { id: true },
  })) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Cash settlement receipt has been reversed.");
}
