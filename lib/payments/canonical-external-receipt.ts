import { Prisma } from "@prisma/client";

/** Exactly one full-value provider clearing debit and one full-value
 * customer-funds-held credit, with validated canonical account classes.
 * An arbitrary balanced journal or partial held credit is not funding.
 */
export function isCanonicalExternalPaymentReceipt(input: Readonly<{
  amount: Prisma.Decimal;
  isQaIsolated?: boolean;
  entries: readonly Readonly<{
    direction: string;
    amount: Prisma.Decimal;
    account: Readonly<{ code: string; purpose: string; category: string }>;
  }>[];
}>): boolean {
  if (input.entries.length !== 2 || !input.amount.gt(0)) return false;
  const clearingCode = input.isQaIsolated
    ? "PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR"
    : "PLATFORM-CASH-CLEARING-ZAR";
  const heldCode = input.isQaIsolated
    ? "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR"
    : "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR";
  const fullValue = (entry: (typeof input.entries)[number], direction: string, code: string, purpose: string, category: string) =>
    entry.direction === direction &&
    entry.amount.equals(input.amount) &&
    entry.account.code === code &&
    entry.account.purpose === purpose &&
    entry.account.category === category;
  return input.entries.some(entry => fullValue(entry, "DEBIT", clearingCode, "CASH_CLEARING", "ASSET"))
    && input.entries.some(entry => fullValue(entry, "CREDIT", heldCode, "HELD", "LIABILITY"));
}

/** A courier release must refer to this payment's own, unreversed receipt,
 * not merely a non-null journal pointer. Correlation is set by every payment
 * posting writer, including the isolated browser/demo writer. */
export const courierExternalReceiptSelect = {
  id: true, type: true, currency: true, correlationId: true,
  totalDebits: true, totalCredits: true, reversalOfJournalId: true,
  reversalJournal: { select: { id: true } },
  entries: { select: { direction: true, amount: true,
    account: { select: { code: true, category: true, purpose: true } } } },
} as const satisfies Prisma.LedgerJournalSelect;

type CourierExternalReceipt = Prisma.LedgerJournalGetPayload<{ select: typeof courierExternalReceiptSelect }>;

export function isBoundCourierExternalReceipt(payment: Readonly<{
  publicReference: string;
  provider: string | null;
  currency: string;
  amount: Prisma.Decimal;
  isQaAcceptance: boolean;
  successLedgerJournalId: string | null;
  successLedgerJournal: CourierExternalReceipt | null;
}>): boolean {
  const j = payment.successLedgerJournal;
  // PAYFAST remains here only for historically settled orders; new payments
  // are governed by the Paystack-only provider registry.
  return Boolean((payment.provider === "PAYSTACK" || payment.provider === "PAYFAST") &&
    payment.currency === "ZAR" && Boolean(payment.publicReference && payment.successLedgerJournalId) && j && j.id === payment.successLedgerJournalId &&
    j.type === "EXTERNAL_PAYMENT_RECEIPT" && j.currency === payment.currency &&
    j.correlationId === payment.publicReference && !j.reversalOfJournalId && !j.reversalJournal &&
    j.totalDebits.equals(payment.amount) && j.totalCredits.equals(payment.amount) &&
    isCanonicalExternalPaymentReceipt({ amount: payment.amount, entries: j.entries, isQaIsolated: payment.isQaAcceptance }));
}
