import type { Prisma } from "@prisma/client";

type ReceiptAccount = Readonly<{
  id: string;
  walletId: string;
  code: string;
  purpose: string;
  category: string;
  currency: string;
}>;
type ReceiptJournal = Readonly<{
  type: string;
  currency: string;
  totalDebits: Prisma.Decimal;
  totalCredits: Prisma.Decimal;
  entries: readonly Readonly<{direction: string; amount: Prisma.Decimal; account: ReceiptAccount}>[];
}>;

/** Recognize only the actual full-value clearing/holding receipt for this
 * platform wallet. Accept the historical advertising holding account as well
 * as the canonical Paystack holding account without rewriting old journals. */
export function resolveManagedMarketingReceiptHoldingAccount(
  journal: ReceiptJournal, platformWalletId: string, gross: Prisma.Decimal,
): ReceiptAccount | null {
  if (journal.type !== "EXTERNAL_PAYMENT_RECEIPT" || journal.currency !== "ZAR" ||
      !gross.gt(0) || journal.entries.length !== 2 ||
      !journal.totalDebits.equals(gross) || !journal.totalCredits.equals(gross)) return null;
  const valid = journal.entries.every(entry =>
    entry.amount.equals(gross) && entry.account.walletId === platformWalletId &&
    entry.account.currency === "ZAR");
  if (!valid) return null;
  const cash = journal.entries.find(({direction, account}) => direction === "DEBIT" &&
    account.code === "PLATFORM-CASH-CLEARING-ZAR" && account.purpose === "CASH_CLEARING" &&
    account.category === "ASSET");
  const held = journal.entries.find(({direction, account}) => direction === "CREDIT" &&
    account.category === "LIABILITY" &&
    ((account.code === "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR" && account.purpose === "HELD") ||
     (account.code === "PLATFORM-ADVERTISING-FUNDS-HELD-ZAR" && account.purpose === "ADVERTISING_FUNDS_HELD")));
  return cash && held ? held.account : null;
}
