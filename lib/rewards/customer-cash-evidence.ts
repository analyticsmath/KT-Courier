import { Prisma, type CashOnDelivery } from "@prisma/client";
import { assertMarketplaceCashJournals } from "@/lib/marketplace-checkout/payment-funding";
import { verifiedSplitWalletAmount } from "@/lib/payments/verified-split-wallet-receipt";

type CashEvidence = CashOnDelivery;
type PaymentBinding = Parameters<typeof verifiedSplitWalletAmount>[1] & { id: string; amount: Prisma.Decimal };

/** Cash is actual spend only after exact order-bound custody and bank
 * remittance evidence. A driver status or non-null journal pointer isn't
 * sufficient, nor is the wallet portion of a deposit. */
export async function verifiedCustomerCashInTx(
  tx: Prisma.TransactionClient, input: {
    cash: CashEvidence; payment: PaymentBinding; orderId: string;
    authoritativeTotal: Prisma.Decimal; digitalRequired: Prisma.Decimal; cashRequired: Prisma.Decimal;
  },
): Promise<{ complete: boolean; amount: Prisma.Decimal; updatedAt: Date }> {
  const { cash, payment, authoritativeTotal, digitalRequired, cashRequired } = input;
  const invalid = () => new Error("Cash reward funding does not match the original order and payment.");
  if (cash.isQaAcceptance || payment.isQaAcceptance || cash.orderId !== input.orderId ||
      cash.paymentId !== payment.id || cash.currency !== "ZAR" || cash.policyMode !== "DEPOSIT_PLUS_COD" ||
      !cashRequired.gt(0) || !digitalRequired.gt(0) || !digitalRequired.plus(cashRequired).eq(authoritativeTotal) ||
      !cash.authoritativePayable.eq(authoritativeTotal) || !cash.digitalRequired.eq(digitalRequired) ||
      !cash.cashObligation.eq(cashRequired)) throw invalid();
  if (cash.status !== "RECONCILED") return { complete: false, amount: new Prisma.Decimal(0), updatedAt: cash.updatedAt };
  const wallet = await verifiedSplitWalletAmount(tx, payment);
  if (!cash.digitalPaid.eq(digitalRequired) || !payment.amount.plus(wallet).eq(digitalRequired) ||
      !cash.cashCollected.eq(cashRequired) || !cash.cashReconciled.eq(cashRequired) ||
      !cash.remittanceDiscrepancy.isZero() || !cash.reconciledAt ||
      !cash.collectionJournalId || !cash.reconciliationJournalId) throw invalid();
  await assertMarketplaceCashJournals(tx, cash);
  return { complete: true, amount: cashRequired, updatedAt: cash.updatedAt };
}
