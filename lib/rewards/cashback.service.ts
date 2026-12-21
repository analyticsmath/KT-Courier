import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { readCustomerRewardEvidenceInTx } from "./customer-reward-evidence.service";
import { cashbackAward, cashbackBasis, cashbackPolicyApplies, cashbackRecoveryAmount } from "./cashback-policy";
import { ensureWalletAvailableAccountInTx } from "@/lib/services/spending-wallet-account.service";
import { ensureWalletForOwnerInTx, ensureLedgerAccountInTx } from "@/lib/services/wallet-account.service";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import { PROMOTION_ACCOUNT_CODES } from "@/lib/promotions/promotion-ledger-policy";

const digest = (paymentId: string) => createHash("sha256").update(paymentId).digest("hex").toUpperCase();
const zero = () => new Prisma.Decimal(0);
async function alert(tx: Prisma.TransactionClient, paymentId: string, reference: string, event: string, amount: Prisma.Decimal, revision: number) {
  await recordAdminAlertIntentInTx(tx, {
    eventType: "CASHBACK_ACTIVITY", aggregateReference: `cashback:${digest(paymentId)}:${event}:${revision}`,
    adminPath: "/admin/cashback", title: `Customer cashback ${event.toLowerCase().replaceAll("_", " ")}`,
    summary: `Payment ${reference}: R${amount.toFixed(2)}. Review cashback activity in the dashboard.`,
    metadata: { paymentId, paymentPublicReference: reference, event, amount: amount.toFixed(2), revision },
  });
}
const include = { entries: { include: { account: { include: { wallet: true } } } }, reversalJournal: { select: { id: true } } } satisfies Prisma.LedgerJournalInclude;
type Journal = Prisma.LedgerJournalGetPayload<{ include: typeof include }>;

function verifyJournal(journal: Journal | null, input: { paymentId: string; userId: string; offerId: string; amount: Prisma.Decimal; recoveryRevision?: number }) {
  const key = digest(input.paymentId);
  const recovery = input.recoveryRevision !== undefined;
  const source = recovery ? `CASHBACK_RECOVERY:${key}:${input.recoveryRevision}` : `CASHBACK_AWARD:${key}`;
  const meta = journal?.metadata && typeof journal.metadata === "object" && !Array.isArray(journal.metadata) ? journal.metadata : {};
  const entry = (ownerType: string, ownerId: string, purpose: string, category: string, direction: string) => journal?.entries.some(row =>
    row.direction === direction && row.amount.eq(input.amount) && row.account.purpose === purpose &&
    row.account.category === category && row.account.currency === "ZAR" && row.account.wallet.ownerType === ownerType &&
    row.account.wallet.ownerId === ownerId && !row.account.wallet.isQaIsolated);
  if (!journal || journal.sourceReference !== source || journal.idempotencyKey !== (recovery ? `cashback-recovery-${key}-${input.recoveryRevision}` : `cashback-award-${key}`) || journal.type !== "GENERAL" || journal.currency !== "ZAR" ||
      journal.reversalOfJournalId || journal.reversalJournal || journal.entries.length !== 2 ||
      !journal.totalDebits.eq(input.amount) || !journal.totalCredits.eq(input.amount) ||
      meta.category !== (recovery ? "CASHBACK_RECOVERY" : "CASHBACK_AWARD") ||
      meta.paymentId !== input.paymentId || meta.customerId !== input.userId || meta.offerId !== input.offerId ||
      meta.amount !== input.amount.toFixed(2) ||
      !entry("PLATFORM", "platform", "PLATFORM_PROMOTION_EXPENSE", "EXPENSE", recovery ? "CREDIT" : "DEBIT") ||
      !entry("CUSTOMER", input.userId, "CUSTOMER_WALLET_AVAILABLE", "LIABILITY", recovery ? "DEBIT" : "CREDIT")) {
    throw new Error("Cashback journal evidence does not match the original award.");
  }
}

async function accounts(tx: Prisma.TransactionClient, customerId: string) {
  const available = await ensureWalletAvailableAccountInTx(tx, { ownerType: "CUSTOMER", ownerId: customerId });
  const platform = await ensureWalletForOwnerInTx(tx, { ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
  const expense = await ensureLedgerAccountInTx(tx, {
    walletId: platform.id, code: PROMOTION_ACCOUNT_CODES.PLATFORM_EXPENSE, purpose: "PLATFORM_PROMOTION_EXPENSE", category: "EXPENSE", currency: "ZAR",
  });
  return { available, expense };
}

/** Only the bounded processor supplies IDs. Funding proof, policies and
 * wallet entries are resolved under one serializable payment/customer lock. */
export async function reconcileCustomerCashback(customerId: string, paymentId: string) {
  return withLedgerRetry(() => prisma.$transaction(async tx => {
    const previous = await tx.customerCashbackEvaluation.findUnique({ where: { paymentId }, include: { offer: true, recoveries: true } });
    if (previous && previous.userId !== customerId) throw new Error("Cashback owner mismatch.");
    const { payment, vatAmount, completed } = await readCustomerRewardEvidenceInTx(tx, customerId, paymentId, Boolean(previous?.awardJournalId));
    if (payment.userId !== customerId || !payment.succeededAt || payment.provider !== "PAYSTACK" || payment.successfulAttempt?.providerEnvironment !== "PRODUCTION" || (payment.successWebhookEvent && payment.successWebhookEvent.environment !== "PRODUCTION")) throw new Error("Commercial verified payment evidence required.");
    const disputes = await tx.paymentDispute.findMany({ where: { paymentId }, select: { status: true } });
    const disputedLoss = disputes.some(dispute => dispute.status === "LOST");
    const pendingDispute = disputes.some(dispute => !["WON", "LOST", "CANCELLED"].includes(dispute.status));
    const basis = cashbackBasis(payment.amount, vatAmount, payment.totalRefundedAmount);
    if (pendingDispute || payment.totalRefundReservedAmount.gt(0)) {
      return "DEFERRED" as const;
    }
    const key = digest(paymentId);
    if (previous) {
      if (!previous.awardJournalId) {
        if (previous.issuedAmount.gt(0)) throw new Error("Cashback award receipt is missing.");
        return "UNCHANGED" as const;
      }
      if (!previous.offerId || !previous.offer) throw new Error("Cashback award policy is missing.");
      const offerId = previous.offerId;
      // Re-read all source money evidence before touching a pooled wallet.
      verifyJournal(await tx.ledgerJournal.findUnique({ where: { id: previous.awardJournalId }, include }), { paymentId, userId: customerId, offerId, amount: previous.issuedAmount });
      let verifiedRecovery = zero();
      for (const recovery of previous.recoveries) {
        verifyJournal(await tx.ledgerJournal.findUnique({ where: { id: recovery.journalId }, include }), { paymentId, userId: customerId, offerId, amount: recovery.amount, recoveryRevision: recovery.revision });
        verifiedRecovery = verifiedRecovery.plus(recovery.amount);
      }
      if (!verifiedRecovery.eq(previous.recoveredAmount)) throw new Error("Cashback recovery receipts do not reconcile.");
      // A temporary fulfilment hold is not itself evidence of a refund.
      const confirmedCancellation = payment.order?.status === "CANCELLED" || payment.marketplaceOrder?.status === "CANCELLED";
      if (!completed && !confirmedCancellation && !disputedLoss && payment.totalRefundedAmount.isZero()) return "DEFERRED" as const;
      const desired = confirmedCancellation || disputedLoss ? zero() : cashbackAward(previous.offer, basis);
      const recoveryAmount = cashbackRecoveryAmount({ issued: previous.issuedAmount, recovered: previous.recoveredAmount, currentEntitlement: desired });
      if (recoveryAmount.isZero()) {
        await tx.customerCashbackEvaluation.update({ where: { paymentId }, data: {
          eligibleBasis: basis, recoveryRequired: zero(),
          status: previous.recoveredAmount.eq(previous.issuedAmount) ? "REVERSED" : previous.recoveredAmount.gt(0) ? "REDUCED" : "AWARDED",
        } });
        return "UNCHANGED" as const;
      }
      const { available, expense } = await accounts(tx, customerId);
      const locked = await tx.$queryRaw<Array<{ currentBalance: Prisma.Decimal }>>(Prisma.sql`SELECT "currentBalance" FROM "LedgerAccount" WHERE "id" = ${available.id} FOR UPDATE`);
      if (!locked.length || locked[0].currentBalance.lt(recoveryAmount)) {
        // Never create a negative wallet or silently write the loss off.
        await tx.customerCashbackEvaluation.update({ where: { paymentId }, data: { eligibleBasis: basis, status: "RECOVERY_REQUIRED", recoveryRequired: recoveryAmount } });
        if (previous.status !== "RECOVERY_REQUIRED" || !previous.recoveryRequired.eq(recoveryAmount)) await alert(tx, paymentId, payment.publicReference, "RECOVERY_REQUIRED", recoveryAmount, previous.revision + 1);
        return "RECOVERY_REQUIRED" as const;
      }
      const revision = previous.revision + 1;
      const journal = await postLedgerJournalWithinTransaction(tx, {
        idempotencyKey: `cashback-recovery-${key}-${revision}`, sourceReference: `CASHBACK_RECOVERY:${key}:${revision}`,
        type: "GENERAL", currency: "ZAR", actor: { kind: "SYSTEM" },
        memo: "Recover ineligible cashback following refund or cancelled fulfilment.",
        correlationId: payment.publicReference,
        metadata: { category: "CASHBACK_RECOVERY", paymentId, customerId, offerId, amount: recoveryAmount.toFixed(2), revision: String(revision) },
        entries: [
          { accountId: available.id, direction: "DEBIT", amount: recoveryAmount.toFixed(2), lineCode: "CASHBACK_WALLET_RECOVERY" },
          { accountId: expense.id, direction: "CREDIT", amount: recoveryAmount.toFixed(2), lineCode: "CASHBACK_EXPENSE_REVERSAL" },
        ],
      });
      const recovered = previous.recoveredAmount.plus(recoveryAmount);
      await tx.customerCashbackRecovery.create({ data: { paymentId, revision, amount: recoveryAmount, journalId: journal.id } });
      await tx.customerCashbackEvaluation.update({ where: { paymentId }, data: {
        eligibleBasis: basis, recoveredAmount: recovered, recoveryRequired: zero(), revision,
        status: recovered.eq(previous.issuedAmount) ? "REVERSED" : "REDUCED",
      } });
      await alert(tx, paymentId, payment.publicReference, "RECOVERED", recoveryAmount, revision);
      return "RECOVERED" as const;
    }
    if (!completed || disputedLoss) return "DEFERRED" as const;
    if (payment.orderId) {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId"=${payment.orderId} FOR UPDATE`);
      const cash = await tx.cashOnDelivery.findUnique({ where: { orderId: payment.orderId } });
      if (cash && (cash.isQaAcceptance || (cash.cashObligation.gt(0) &&
        (cash.status !== "RECONCILED" || !cash.cashReconciled.eq(cash.cashObligation) || !cash.reconciliationJournalId)))) return "DEFERRED" as const;
    }

    const paidAt = payment.succeededAt;
    const offers = await tx.customerCashbackOffer.findMany({
      where: {
        status: { in: ["ACTIVE", "ENDED"] }, approvedByUserId: { not: null }, activatedAt: { lte: paidAt },
        startsAt: { lte: paidAt }, endsAt: { gt: paidAt }, OR: [{ endedAt: null }, { endedAt: { gt: paidAt } }],
        AND: [{ OR: [{ customerIds: { isEmpty: true } }, { customerIds: { has: customerId } }] }],
      }, orderBy: { id: "asc" },
    });
    if (offers.length) {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CustomerCashbackOffer" WHERE "id" IN (${Prisma.join(offers.map(offer => offer.id))}) ORDER BY "id" FOR UPDATE`);
    }
    const eligible = offers
      .filter(offer => offer.approvedAt && offer.approvedByUserId && offer.approvedByUserId !== offer.createdByUserId && cashbackPolicyApplies(offer, customerId, paidAt))
      .map(offer => ({ offer, amount: cashbackAward(offer, basis) }))
      .filter(option => option.amount.gt(0))
      .sort((a, b) => b.amount.cmp(a.amount) || a.offer.id.localeCompare(b.offer.id));
    for (const { offer, amount } of eligible) {
      const [priorUsage, total] = await Promise.all([
        tx.customerCashbackEvaluation.count({ where: { offerId: offer.id, userId: customerId, issuedAmount: { gt: 0 } } }),
        tx.customerCashbackEvaluation.aggregate({ where: { offerId: offer.id }, _sum: { issuedAmount: true } }),
      ]);
      if (priorUsage >= offer.perCustomerLimit || (total._sum.issuedAmount ?? zero()).plus(amount).gt(offer.approvedBudget)) continue;
      const { available, expense } = await accounts(tx, customerId);
      const journal = await postLedgerJournalWithinTransaction(tx, {
        idempotencyKey: `cashback-award-${key}`, sourceReference: `CASHBACK_AWARD:${key}`,
        type: "GENERAL", currency: "ZAR", actor: { kind: "SYSTEM" },
        correlationId: payment.publicReference, memo: "Cashback for completed eligible order.",
        metadata: { category: "CASHBACK_AWARD", paymentId, customerId, offerId: offer.id, amount: amount.toFixed(2), basis: basis.toFixed(2) },
        entries: [
          { accountId: expense.id, direction: "DEBIT", amount: amount.toFixed(2), lineCode: "CASHBACK_EXPENSE" },
          { accountId: available.id, direction: "CREDIT", amount: amount.toFixed(2), lineCode: "CASHBACK_WALLET_CREDIT" },
        ],
      });
      await tx.customerCashbackEvaluation.create({ data: { paymentId, userId: customerId, offerId: offer.id, status: "AWARDED", paymentReference: payment.publicReference, eligibleBasis: basis, issuedAmount: amount, awardJournalId: journal.id, revision: 1 } });
      // A write to the locked offer ensures concurrent Serializable readers of
      // its budget retry rather than awarding against an obsolete snapshot.
      await tx.customerCashbackOffer.update({ where: { id: offer.id }, data: { updatedAt: new Date() } });
      await alert(tx, paymentId, payment.publicReference, "AWARDED", amount, 1);
      return "AWARDED" as const;
    }
    await tx.customerCashbackEvaluation.create({ data: { paymentId, userId: customerId, status: "NOT_ELIGIBLE", paymentReference: payment.publicReference, eligibleBasis: basis } });
    return "NOT_ELIGIBLE" as const;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 }));
}
