import { verifiedCodCollectionReceipt } from "@/lib/payments/verified-cod-collection-receipt";
import { verifiedSplitWalletReceipt } from "@/lib/payments/verified-split-wallet-receipt";
import { assertMarketplaceDigitalFunding, marketplaceDigitalReceiptInclude } from "@/lib/marketplace-checkout/payment-funding";
import { isHighRiskCashPolicyEvidence } from "@/lib/settings/high-risk-region-policy";
import { assertDriverCashCapacityForCollection } from "@/lib/services/driver-cash-capacity.service";
import { computeDriverCashRemittanceDueAt } from "@/lib/services/driver-cash-overdue-policy";
import { getCourierPaymentReadiness } from "@/lib/services/courier-payment-readiness.service";
import { recordCourierCashEventInTx } from "@/lib/notifications/courier-cash-publication";
import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { ensureOwnerWalletIsolatedForQaInTx, ensureQaPlatformSandboxAccountsInTx } from "@/lib/qa-acceptance/ledger";

export class CashOnDeliveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const money = (value: string) => {
  const parsed = new Prisma.Decimal(value);
  if (parsed.isNegative() || !parsed.isFinite() || parsed.decimalPlaces() > 2) throw new CashOnDeliveryError("COD_AMOUNT_MISMATCH", "Cash amount is invalid.");
  return parsed;
};
const hash = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reference = (prefix: string, id: string) => `${prefix}-${id.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`;

async function custodyAccounts(driverId: string, tx: Prisma.TransactionClient, isQaAcceptance = false) {
  if (isQaAcceptance) {
    const [sandbox, driverWallet] = await Promise.all([
      ensureQaPlatformSandboxAccountsInTx(tx),
      ensureOwnerWalletIsolatedForQaInTx(tx, { ownerType: "DRIVER", ownerId: driverId }),
    ]);
    const driverCash = await ensureLedgerAccount({ walletId: driverWallet.id, code: reference("DRIVER-COD-CASH", driverId), purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }, tx);
    return {
      held: sandbox.fundsHeld,
      driverCash,
      platformCash: sandbox.cashClearing,
      shortageSuspense: sandbox.codShortageSuspense,
      platformAdjustment: sandbox.adjustment,
    };
  }
  const [platformWallet, driverWallet] = await Promise.all([
    ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" }, tx),
    ensureWalletForOwner({ ownerType: "DRIVER", ownerId: driverId, currency: "ZAR" }, tx),
  ]);
  const [held, driverCash, platformCash, shortageSuspense, platformAdjustment] = await Promise.all([
    ensureLedgerAccount({ walletId: platformWallet.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }, tx),
    ensureLedgerAccount({ walletId: driverWallet.id, code: reference("DRIVER-COD-CASH", driverId), purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }, tx),
    ensureLedgerAccount({ walletId: platformWallet.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }, tx),
    ensureLedgerAccount({ walletId: platformWallet.id, code: "PLATFORM-CASH-SHORT-OVER-SUSPENSE-ZAR", purpose: "COD_SHORTAGE_SUSPENSE", category: "EXPENSE", currency: "ZAR" }, tx),
    ensureLedgerAccount({ walletId: platformWallet.id, code: "PLATFORM-ADJUSTMENT-ZAR", purpose: "ADJUSTMENT", category: "EQUITY", currency: "ZAR" }, tx),
  ]);
  return { held, driverCash, platformCash, shortageSuspense, platformAdjustment };
}

export async function createCashOnDeliveryObligation(input: {
  orderId: string; paymentId?: string; policyMode: "FULL_COD" | "DEPOSIT_PLUS_COD";
  authoritativePayable: string; digitalRequired: string; digitalPaid?: string; isQaAcceptance?: boolean;
}) {
  const payable = money(input.authoritativePayable); const digitalRequired = money(input.digitalRequired); const digitalPaid = money(input.digitalPaid ?? "0");
  const cashObligation = payable.sub(digitalRequired);
  if (cashObligation.isNegative() || digitalPaid.greaterThan(digitalRequired) ||
      (input.policyMode === "FULL_COD" && (!digitalRequired.isZero() || !digitalPaid.isZero())))
    throw new CashOnDeliveryError("COD_AMOUNT_MISMATCH", "COD payment split is invalid.");
  return createCashOnDeliveryObligationWithinTransaction(prisma, { ...input, authoritativePayable: payable.toFixed(2), digitalRequired: digitalRequired.toFixed(2), digitalPaid: digitalPaid.toFixed(2) });
}

export async function createCashOnDeliveryObligationWithinTransaction(tx: Prisma.TransactionClient, input: { orderId: string; paymentId?: string; policyMode: "FULL_COD" | "DEPOSIT_PLUS_COD"; authoritativePayable: string; digitalRequired: string; digitalPaid?: string; policyEvidence?: unknown; isQaAcceptance?: boolean }) {
  if (isHighRiskCashPolicyEvidence(input.policyEvidence)) {
    throw new CashOnDeliveryError("HIGH_RISK_CASH_RESTRICTED", "Cash cannot be committed for a high-risk parcel pickup or drop-off area.");
  }
  const payable = money(input.authoritativePayable); const digitalRequired = money(input.digitalRequired); const digitalPaid = money(input.digitalPaid ?? "0"); const cashObligation = payable.sub(digitalRequired);
  if (cashObligation.isNegative() || digitalPaid.greaterThan(digitalRequired) ||
      (input.policyMode === "FULL_COD" && (!digitalRequired.isZero() || !digitalPaid.isZero())))
    throw new CashOnDeliveryError("COD_AMOUNT_MISMATCH", "COD payment split is invalid.");
  let isQaAcceptance = input.isQaAcceptance;
  if (isQaAcceptance === undefined) {
    const orderRow =
      typeof tx.order?.findUnique === "function"
        ? await tx.order.findUnique({ where: { id: input.orderId }, select: { isQaAcceptance: true } }).catch(() => null)
        : null;
    isQaAcceptance = Boolean(orderRow?.isQaAcceptance);
  }
  return tx.cashOnDelivery.create({ data: { publicReference: `COD-${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`, orderId: input.orderId, paymentId: input.paymentId, policyMode: input.policyMode, authoritativePayable: payable, digitalRequired, digitalPaid, cashObligation, isQaAcceptance: Boolean(isQaAcceptance), status: input.policyMode === "FULL_COD" ? "READY_FOR_COLLECTION" : "PENDING", events: { create: { operationId: `commit:${input.orderId}`, requestHash: hash({ orderId: input.orderId, policyMode: input.policyMode, payable: payable.toFixed(2), digitalRequired: digitalRequired.toFixed(2) }), eventType: "COMMITTED", safeEvidence: input.policyEvidence as Prisma.InputJsonValue | undefined } } } });
}

/**
 * A wallet contribution is real only after the reserved-wallet consumption
 * journal is posted. The caller must pass the receipt returned by the canonical
 * wallet service; neither a client-provided amount nor Payment.metadata alone
 * can fund COD delivery.
 */
async function verifiedWalletDepositContribution(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string;
    orderId: string;
    walletReceipt?: { amount: string; journalId: string };
  },
): Promise<Prisma.Decimal> {
  if (!input.walletReceipt) return new Prisma.Decimal(0);
  const amount = money(input.walletReceipt.amount);
  if (amount.lessThanOrEqualTo(0)) throw new CashOnDeliveryError("COD_DEPOSIT_NOT_SATISFIED", "Wallet contribution must be positive.");
  const payment = await tx.payment.findUnique({
    where: { id: input.paymentId },
    select: { id: true, publicReference: true, orderId: true, subjectType: true, status: true, successLedgerJournalId: true, metadata: true },
  });
  const meta = payment?.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata)
    ? payment.metadata as Record<string, unknown>
    : {};
  if (
    !payment || payment.orderId !== input.orderId || payment.subjectType !== "COURIER_ORDER" ||
    payment.status !== "SUCCEEDED" || !payment.successLedgerJournalId ||
    meta.walletSplit !== true || meta.walletAmount !== amount.toFixed(2)
  ) throw new CashOnDeliveryError("COD_DEPOSIT_NOT_SATISFIED", "Wallet split is not backed by a verified parcel payment.");

  const journal = await tx.ledgerJournal.findUnique({
    where: { id: input.walletReceipt.journalId },
    select: {
      idempotencyKey: true, currency: true, sourceReference: true, metadata: true,
      totalDebits: true, totalCredits: true, reversalOfJournalId: true,
      reversalJournal: { select: { id: true } },
    },
  });
  const evidence = journal?.metadata && typeof journal.metadata === "object" && !Array.isArray(journal.metadata)
    ? journal.metadata as Record<string, unknown>
    : {};
  if (
    !journal || journal.currency !== "ZAR" ||
    journal.idempotencyKey !== `wallet-consume:paystack:wallet-consume:${payment.publicReference}` ||
    typeof journal.sourceReference !== "string" ||
    journal.sourceReference.toUpperCase() !== `WALLET_CONSUME:${payment.publicReference}`.toUpperCase() ||
    !journal.totalDebits.equals(amount) || !journal.totalCredits.equals(amount) ||
    journal.reversalOfJournalId || journal.reversalJournal ||
    evidence.category !== "WALLET_SPEND_CONSUMPTION" ||
    evidence.subjectType !== "COURIER_ORDER" || evidence.subjectId !== input.orderId ||
    evidence.subjectReference !== payment.publicReference ||
    evidence.fromReserved !== true || evidence.amount !== amount.toFixed(2) ||
    evidence.ownerType !== meta.walletOwnerType || evidence.ownerId !== meta.walletOwnerId
  ) throw new CashOnDeliveryError("COD_DEPOSIT_NOT_SATISFIED", "Wallet contribution has no matching immutable consumption journal.");
  return amount;
}

/** Called only by the verified payment-success transaction after its ledger receipt is posted. */
export async function activateDepositCashOnDeliveryWithinTransaction(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string;
    orderId: string | null;
    amount: Prisma.Decimal;
    verifiedEventReference: string;
    walletReceipt?: { amount: string; journalId: string };
    marketplaceStoreOrderId?: string;
  },
) {
  if (!input.orderId) return null;
  const cod = await tx.cashOnDelivery.findUnique({ where: { orderId: input.orderId } });
  if (!cod || cod.policyMode !== "DEPOSIT_PLUS_COD") return null;
  let walletReceipt = input.walletReceipt;
  let walletAmount: Prisma.Decimal;
  if (input.marketplaceStoreOrderId) {
    // The bridge is created in this transaction; bind the new courier order's
    // immutable source snapshot to the exact parent checkout and payment.
    const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, include: marketplaceDigitalReceiptInclude });
    const source = await tx.marketplaceStoreOrder.findUnique({ where: { id: input.marketplaceStoreOrderId }, include: { marketplaceOrder: true } });
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: { source: true, storeId: true, pricingSnapshot: true, isQaAcceptance: true } });
    const snapshot = order?.pricingSnapshot as Record<string, unknown> | null;
    if (!payment || !source || !order || order.source !== "STORE" || order.storeId !== source.storeId ||
        snapshot?.marketplaceStoreOrderReference !== source.publicReference ||
        source.marketplaceOrder.paymentId !== payment.id || payment.marketplaceOrderId !== source.marketplaceOrderId ||
        payment.marketplaceCheckoutId !== source.marketplaceOrder.checkoutId ||
        !payment.amount.equals(input.amount) || !source.groupTotal.equals(cod.authoritativePayable) ||
        Boolean(payment.isQaAcceptance) !== Boolean(order.isQaAcceptance) || cod.paymentId !== payment.id) {
      throw new CashOnDeliveryError("COD_DEPOSIT_NOT_SATISFIED", "Marketplace deposit is not bound to the courier order.");
    }
    await assertMarketplaceDigitalFunding(tx, payment, cod.digitalRequired.toFixed(2));
    const split = await verifiedSplitWalletReceipt(tx, payment);
    walletAmount = split?.amount ?? new Prisma.Decimal(0);
    walletReceipt = split ? { amount: split.amount.toFixed(2), journalId: split.journalId } : undefined;
  } else {
    walletAmount = await verifiedWalletDepositContribution(tx, {
      paymentId: input.paymentId, orderId: input.orderId, walletReceipt,
    });
  }
  const digitallyFunded = input.amount.add(walletAmount);
  if (cod.status === "READY_FOR_COLLECTION" && cod.paymentId === input.paymentId && cod.digitalPaid.equals(cod.digitalRequired) && digitallyFunded.equals(cod.digitalRequired)) return cod;
  if (cod.status !== "PENDING" || !digitallyFunded.equals(cod.digitalRequired)) throw new CashOnDeliveryError("COD_DEPOSIT_NOT_SATISFIED", "Verified provider and wallet contributions do not satisfy the committed COD deposit.");
  return tx.cashOnDelivery.update({
    where: { id: cod.id },
    data: {
      paymentId: input.paymentId,
      digitalPaid: digitallyFunded,
      status: "READY_FOR_COLLECTION",
      version: { increment: 1 },
      events: {
        create: {
          operationId: `deposit-verified:${input.paymentId}`,
          requestHash: hash({
            paymentId: input.paymentId,
            event: input.verifiedEventReference,
            providerAmount: input.amount.toFixed(2),
            walletAmount: walletAmount.toFixed(2),
            walletJournalId: walletReceipt?.journalId ?? null,
          }),
          eventType: "DEPOSIT_VERIFIED",
          safeEvidence: {
            verifiedEventReference: input.verifiedEventReference,
            providerAmount: input.amount.toFixed(2),
            walletAmount: walletAmount.toFixed(2),
            walletJournalId: walletReceipt?.journalId ?? null,
          },
        },
      },
    },
  });
}

/**
 * A duplicate COD collection is recoverable after delivery and driver unassignment,
 * but only by the original recorded driver actor. Possession of an operation ID,
 * the amount and the original driver-profile ID is not authorization.
 */
export async function assertCashCollectionReplayAuthority(
  db: Pick<Prisma.TransactionClient, "cashOnDeliveryEvent">,
  receipt: Readonly<{ id: string; collectorDriverId: string | null }>,
  input: Readonly<{ collectorDriverId: string; actorUserId: string; operationId: string }>,
  requestHash: string,
): Promise<void> {
  if (receipt.collectorDriverId !== input.collectorDriverId) {
    throw new CashOnDeliveryError("COD_COLLECTOR_NOT_AUTHORIZED", "Cash collection belongs to another driver.");
  }
  const evidence = await db.cashOnDeliveryEvent.findUnique({
    where: { operationId: `collection:${input.operationId}` },
    select: {
      cashOnDeliveryId: true, eventType: true, actorUserId: true,
      requestHash: true,
    },
  });
  if (
    !evidence ||
    evidence.cashOnDeliveryId !== receipt.id ||
    evidence.eventType !== "COLLECTED" ||
    evidence.actorUserId !== input.actorUserId ||
    evidence.requestHash !== requestHash
  ) {
    throw new CashOnDeliveryError("COD_COLLECTOR_NOT_AUTHORIZED", "Cash collection receipt is unavailable for this driver.");
  }
}

export async function recordCashCollection(input: { orderId: string; collectorDriverId: string; actorUserId: string; amount: string; operationId: string }) {
  const amount = money(input.amount); const requestHash = hash({ orderId: input.orderId, collectorDriverId: input.collectorDriverId, amount: amount.toFixed(2) });
  const run = () => prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId" = ${input.orderId} FOR UPDATE`);
    if (rows.length !== 1) throw new CashOnDeliveryError("NOT_COD_ORDER", "Order has no COD obligation.");
    const cod = await tx.cashOnDelivery.findUnique({ where: { id: rows[0].id }, include: { order: true } });
    if (!cod) throw new CashOnDeliveryError("NOT_COD_ORDER", "Order has no COD obligation.");
    if (cod.collectionOperationId === input.operationId) {
      if (cod.collectionRequestHash !== requestHash) throw new CashOnDeliveryError("COD_COLLECTION_CONFLICT", "Collection operation conflicts with existing evidence.");
      await assertCashCollectionReplayAuthority(tx, cod, input, requestHash);
      return cod;
    }
    if (cod.status === "COLLECTED" || cod.status === "RECONCILED") throw new CashOnDeliveryError("COD_ALREADY_COLLECTED", "Cash is already collected.");
    if (cod.status !== "READY_FOR_COLLECTION" || cod.order.currentDriverProfileId !== input.collectorDriverId) throw new CashOnDeliveryError("COD_COLLECTOR_NOT_AUTHORIZED", "Collector is not assigned to this COD order.");
    if (!["IN_TRANSIT", "DELIVERY_ATTEMPTED", "DELIVERED", "COMPLETED"].includes(cod.order.status)) throw new CashOnDeliveryError("COD_DELIVERY_NOT_READY", "Cash can only be collected after pickup during delivery.");
    const funding = await getCourierPaymentReadiness(input.orderId, tx);
    if (funding.reasonCode === "CASH_RISK_RESTRICTED") {
      throw new CashOnDeliveryError("COD_COLLECTOR_NOT_AUTHORIZED", "Cash collection is restricted for this pickup or drop-off locality.");
    }
    if (cod.policyMode === "DEPOSIT_PLUS_COD" && (!funding.dispatchEligible || funding.status !== "DEPOSIT_PAID_CASH_DUE")) {
      throw new CashOnDeliveryError("COD_DEPOSIT_NOT_SATISFIED", "Verified digital deposit is required before cash collection.");
    }
    if (cod.policyMode === "FULL_COD" && (!funding.dispatchEligible || funding.status !== "CASH_DUE_ON_DELIVERY")) {
      throw new CashOnDeliveryError("COD_COLLECTOR_NOT_AUTHORIZED", "Cash collection requires a valid authorized legacy COD obligation.");
    }
    if (!amount.equals(cod.cashObligation.sub(cod.cashCollected))) throw new CashOnDeliveryError("COD_OVER_COLLECTION", "Collection amount must equal the outstanding cash obligation.");
    // Never allow a legacy/manual assignment to bypass the money custody cap.
    // This locks the same driver row as the assignment entrypoint.
    await assertDriverCashCapacityForCollection(tx, input.collectorDriverId, input.orderId, amount);
    const accounts = await custodyAccounts(input.collectorDriverId, tx, Boolean(cod.isQaAcceptance || cod.order.isQaAcceptance));
    const journal = await postLedgerJournalWithinTransaction(tx, { idempotencyKey: `cod-collect:${input.operationId}`, type: "GENERAL", currency: "ZAR", sourceReference: `cod:${cod.publicReference}:collection`, correlationId: cod.publicReference, memo: "COD cash collection into driver custody", actor: { kind: "USER", userId: input.actorUserId }, metadata: { codReference: cod.publicReference, collectorDriverId: input.collectorDriverId }, entries: [{ accountId: accounts.driverCash.id, direction: "DEBIT", amount: amount.toFixed(2), lineCode: "DRIVER_CASH_CUSTODY" }, { accountId: accounts.held.id, direction: "CREDIT", amount: amount.toFixed(2), lineCode: "CUSTOMER_FUNDS_HELD" }] });
    const collectedAt = new Date();
    const remittanceDueAt = computeDriverCashRemittanceDueAt(collectedAt);
    const collected = await tx.cashOnDelivery.update({ where: { id: cod.id }, data: { cashCollected: { increment: amount }, status: "COLLECTED", collectorDriverId: input.collectorDriverId, collectedAt, remittanceDueAt, collectionOperationId: input.operationId, collectionRequestHash: requestHash, collectionJournalId: journal.id, version: { increment: 1 }, events: { create: { operationId: `collection:${input.operationId}`, requestHash, eventType: "COLLECTED", actorUserId: input.actorUserId } } } });
    await recordCourierCashEventInTx(tx, {
      orderId: cod.orderId,
      orderNumber: cod.order.orderNumber,
      codReference: cod.publicReference,
      sourceEventOperationId: `collection:${input.operationId}`,
      eventType: "COLLECTED",
      amountZar: amount.toFixed(2),
    });
    return collected;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  try {
    return await withLedgerRetry(run);
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      const winner = await prisma.cashOnDelivery.findUnique({ where: { orderId: input.orderId } });
      if (winner?.collectionOperationId === input.operationId && winner.collectionRequestHash === requestHash) {
        await assertCashCollectionReplayAuthority(prisma, winner, input, requestHash);
        return winner;
      }
    }
    throw error;
  }
}

export async function reconcileCashCollection(input: { orderId: string; actorUserId: string; receivedAmount: string; operationId: string; evidenceReference?: string; allowPartial?: boolean }) {
  const received = money(input.receivedAmount);
  const allowPartial = input.allowPartial === true;
  const requestHash = hash(
    allowPartial
      ? { orderId: input.orderId, received: received.toFixed(2), evidenceReference: input.evidenceReference ?? null, allowPartial: true }
      : { orderId: input.orderId, received: received.toFixed(2), evidenceReference: input.evidenceReference ?? null },
  );
  const run = () => prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId" = ${input.orderId} FOR UPDATE`);
    if (rows.length !== 1) throw new CashOnDeliveryError("NOT_COD_ORDER", "Order has no COD obligation.");
    const cod = await tx.cashOnDelivery.findUnique({ where: { id: rows[0].id }, include: { order: { select: { isQaAcceptance: true } } } });
    if (!cod?.collectorDriverId) throw new CashOnDeliveryError("COD_NOT_RECONCILABLE", "COD collection has no collector custody evidence.");
    const priorPartial = await tx.cashOnDeliveryEvent.findUnique({ where: { operationId: `partial-remit:${input.operationId}` } });
    if (priorPartial) {
      if (priorPartial.eventType !== "PARTIAL_REMITTANCE" || priorPartial.cashOnDeliveryId !== cod.id || priorPartial.requestHash !== requestHash || priorPartial.actorUserId !== input.actorUserId) {
        throw new CashOnDeliveryError("COD_RECONCILIATION_CONFLICT", "Remittance operation conflicts with its immutable receipt.");
      }
      return cod;
    }
    const prior = await tx.cashOnDeliveryReconciliation.findUnique({ where: { operationId: input.operationId } });
    if (prior) {
      if (prior.cashOnDeliveryId !== cod.id || prior.requestHash !== requestHash || prior.collectorDriverId !== cod.collectorDriverId || prior.reconciledByUserId !== input.actorUserId) throw new CashOnDeliveryError("COD_RECONCILIATION_CONFLICT", "Remittance operation conflicts with its immutable receipt.");
      return cod;
    }
    if (cod.reconciliationStatus === "PHYSICAL_DELIVERY_REVIEW_PENDING") throw new CashOnDeliveryError("COD_REVIEW_REQUIRED", "Complete the independent physical-delivery review before cash reconciliation.");
    if (cod.reconciliationJournalId || cod.suspenseJournalId) throw new CashOnDeliveryError("COD_ALREADY_RECONCILED", "COD collection is already reconciled.");
    if (cod.status !== "COLLECTED") throw new CashOnDeliveryError("COD_NOT_RECONCILABLE", "COD cash cannot be reconciled from current state.");
    const isQa = Boolean(cod.isQaAcceptance || cod.order.isQaAcceptance);
    if (!await verifiedCodCollectionReceipt(tx, cod, isQa)) {
      throw new CashOnDeliveryError("COD_NOT_RECONCILABLE", "The original cash collection ledger evidence is missing, reversed or inconsistent.");
    }

    const cashReconciledSoFar = cod.cashReconciled ?? new Prisma.Decimal(0);
    const remainingToReconcile = cod.cashCollected.sub(cashReconciledSoFar);
    if (cashReconciledSoFar.isNegative() || remainingToReconcile.lessThanOrEqualTo(0)) throw new CashOnDeliveryError("COD_NOT_RECONCILABLE", "Collected cash has no valid outstanding remittance balance.");
    if (received.greaterThan(remainingToReconcile)) throw new CashOnDeliveryError("COD_OVER_COLLECTION", "Received remittance cannot exceed outstanding collected cash.");

    if (allowPartial) {
      if (received.lessThanOrEqualTo(0)) throw new CashOnDeliveryError("COD_OVER_COLLECTION", "Partial remittance amount must be positive.");
      const accounts = await custodyAccounts(cod.collectorDriverId, tx, isQa);
      const newReconciled = cashReconciledSoFar.add(received);
      const fullyCleared = newReconciled.equals(cod.cashCollected);
      const journal = await postLedgerJournalWithinTransaction(tx, {
        idempotencyKey: `cod-reconcile:${input.operationId}`,
        type: "GENERAL",
        currency: "ZAR",
        sourceReference: fullyCleared
          ? `cod:${cod.publicReference}:reconciliation`
          : `cod:${cod.publicReference}:partial-reconciliation:${input.operationId}`,
        correlationId: cod.publicReference,
        memo: fullyCleared
          ? "COD driver custody final remittance clearance"
          : `COD partial driver custody remittance (received: ${received.toFixed(2)}, remaining: ${cod.cashCollected.sub(newReconciled).toFixed(2)})`,
        actor: { kind: "USER", userId: input.actorUserId },
        metadata: {
          codReference: cod.publicReference,
          collectorDriverId: cod.collectorDriverId,
          receivedAmount: received.toFixed(2),
          remainingAfter: cod.cashCollected.sub(newReconciled).toFixed(2),
          partial: !fullyCleared,
        },
        entries: [
          { accountId: accounts.platformCash.id, direction: "DEBIT" as const, amount: received.toFixed(2), lineCode: "PLATFORM_CASH_RECEIVED" },
          { accountId: accounts.driverCash.id, direction: "CREDIT" as const, amount: received.toFixed(2), lineCode: "DRIVER_CUSTODY_RELEASED" },
        ],
      });
      if (fullyCleared) {
        return tx.cashOnDelivery.update({
          where: { id: cod.id },
          data: {
            cashReconciled: newReconciled,
            remittanceDiscrepancy: new Prisma.Decimal(0),
            status: "RECONCILED",
            reconciliationStatus: "RECONCILED",
            reconciledAt: new Date(),
            reconciliationActorId: input.actorUserId,
            reconciliationJournalId: journal.id,
            version: { increment: 1 },
            reconciliations: {
              create: {
                operationId: input.operationId,
                requestHash,
                expectedAmount: remainingToReconcile,
                receivedAmount: received,
                discrepancyAmount: new Prisma.Decimal(0),
                collectorDriverId: cod.collectorDriverId,
                reconciledByUserId: input.actorUserId,
                evidenceReference: input.evidenceReference,
                journalId: journal.id,
              },
            },
            events: {
              create: {
                operationId: `reconciliation:${input.operationId}`,
                requestHash,
                eventType: "RECONCILED",
                actorUserId: input.actorUserId,
                safeEvidence: { receivedAmount: received.toFixed(2), totalReconciled: newReconciled.toFixed(2), discrepancy: "0.00", journalId: journal.id },
              },
            },
          },
        });
      }
      return tx.cashOnDelivery.update({
        where: { id: cod.id },
        data: {
          cashReconciled: newReconciled,
          version: { increment: 1 },
          events: {
            create: {
              operationId: `partial-remit:${input.operationId}`,
              requestHash,
              eventType: "PARTIAL_REMITTANCE",
              actorUserId: input.actorUserId,
              safeEvidence: {
                receivedAmount: received.toFixed(2),
                totalReconciled: newReconciled.toFixed(2),
                remaining: cod.cashCollected.sub(newReconciled).toFixed(2),
                evidenceReference: input.evidenceReference ?? null,
                journalId: journal.id,
              },
            },
          },
        },
      });
    }

    const accounts = await custodyAccounts(cod.collectorDriverId, tx, isQa);
    const hasDiscrepancy = received.lessThan(remainingToReconcile);
    const discrepancy = hasDiscrepancy ? remainingToReconcile.sub(received) : new Prisma.Decimal(0);

    const journalEntries = [
      ...(received.greaterThan(0) ? [{ accountId: accounts.platformCash.id, direction: "DEBIT" as const, amount: received.toFixed(2), lineCode: "PLATFORM_CASH_RECEIVED" }] : []),
      ...(hasDiscrepancy ? [{ accountId: accounts.shortageSuspense.id, direction: "DEBIT" as const, amount: discrepancy.toFixed(2), lineCode: "COD_SHORTAGE_SUSPENSE" }] : []),
      { accountId: accounts.driverCash.id, direction: "CREDIT" as const, amount: remainingToReconcile.toFixed(2), lineCode: "DRIVER_CUSTODY_RELEASED" },
    ];

    const journal = await postLedgerJournalWithinTransaction(tx, {
      idempotencyKey: `cod-reconcile:${input.operationId}`,
      type: "GENERAL",
      currency: "ZAR",
      sourceReference: `cod:${cod.publicReference}:reconciliation`,
      correlationId: cod.publicReference,
      memo: hasDiscrepancy
        ? `COD driver custody handover with discrepancy (received: ${received.toFixed(2)}, shortage: ${discrepancy.toFixed(2)})`
        : "COD driver custody handover",
      actor: { kind: "USER", userId: input.actorUserId },
      metadata: { codReference: cod.publicReference, collectorDriverId: cod.collectorDriverId, shortage: discrepancy.toFixed(2) },
      entries: journalEntries,
    });

    const targetStatus = hasDiscrepancy ? "UNDER_RECONCILIATION" : "RECONCILED";
    const targetReconStatus = hasDiscrepancy ? "UNDER_RECONCILIATION" : "RECONCILED";

    return tx.cashOnDelivery.update({
      where: { id: cod.id },
      data: {
        cashReconciled: cashReconciledSoFar.add(received),
        remittanceDiscrepancy: discrepancy,
        status: targetStatus,
        reconciliationStatus: targetReconStatus,
        reconciledAt: new Date(),
        reconciliationActorId: input.actorUserId,
        reconciliationJournalId: hasDiscrepancy ? null : journal.id,
        suspenseJournalId: hasDiscrepancy ? journal.id : null,
        version: { increment: 1 },
        reconciliations: {
          create: {
            operationId: input.operationId,
            requestHash,
            expectedAmount: remainingToReconcile,
            receivedAmount: received,
            discrepancyAmount: discrepancy,
            collectorDriverId: cod.collectorDriverId,
            reconciledByUserId: input.actorUserId,
            evidenceReference: input.evidenceReference,
            journalId: journal.id,
          },
        },
        events: {
          create: {
            operationId: `reconciliation:${input.operationId}`,
            requestHash,
            eventType: hasDiscrepancy ? "UNDER_RECONCILIATION" : "RECONCILED",
            actorUserId: input.actorUserId,
            safeEvidence: { discrepancy: discrepancy.toFixed(2), journalId: journal.id },
          },
        },
      },
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  return withLedgerRetry(run);
}

export async function adjustCashOnDelivery(input: {
  orderId: string;
  actorUserId: string;
  adjustmentReason: string;
  adjustmentNotes?: string;
  adjustmentType: "FORGIVE_SHORTAGE" | "RECOVER_FROM_DRIVER";
  operationId: string;
  expectedAmount?: string;
  evidenceReference?: string;
}) {
  const requestHash = hash({
    orderId: input.orderId,
    reason: input.adjustmentReason,
    type: input.adjustmentType,
    notes: input.adjustmentNotes ?? null,
    ...(input.expectedAmount ? { expectedAmount: money(input.expectedAmount).toFixed(2), evidenceReference: input.evidenceReference ?? null } : {}),
  });

  const run = () => prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId" = ${input.orderId} FOR UPDATE`);
    if (rows.length !== 1) throw new CashOnDeliveryError("NOT_COD_ORDER", "Order has no COD obligation.");
    const cod = await tx.cashOnDelivery.findUnique({ where: { id: rows[0].id }, include: { order: { select: { isQaAcceptance: true } } } });
    if (!cod) throw new CashOnDeliveryError("NOT_COD_ORDER", "Order has no COD obligation.");

    const prior = await tx.cashOnDeliveryEvent.findUnique({ where: { operationId: `adjust:${input.operationId}` } });
    if (prior) {
      if (prior.cashOnDeliveryId !== cod.id || prior.eventType !== "ADMIN_ADJUSTED" || prior.requestHash !== requestHash || prior.actorUserId !== input.actorUserId) throw new CashOnDeliveryError("COD_ADJUSTMENT_CONFLICT", "Adjustment operation conflicts with its immutable receipt.");
      return cod;
    }

    if (cod.adjustmentJournalId) {
      throw new CashOnDeliveryError("COD_ALREADY_ADJUSTED", "COD remittance discrepancy has already been adjusted.");
    }

    if (cod.status !== "UNDER_RECONCILIATION" || cod.remittanceDiscrepancy.lessThanOrEqualTo(0) || !cod.collectorDriverId) {
      throw new CashOnDeliveryError("COD_NOT_ADJUSTABLE", "COD order has no outstanding remittance discrepancy to adjust.");
    }

    const isQa = Boolean(cod.isQaAcceptance || cod.order.isQaAcceptance);
    const amount = cod.remittanceDiscrepancy;
    if (!await verifiedCodCollectionReceipt(tx, cod, isQa) ||
        !cod.suspenseJournalId || !cod.cashCollected.sub(cod.cashReconciled).equals(amount) ||
        cod.reconciliationStatus !== "UNDER_RECONCILIATION" ||
        (input.expectedAmount && (!amount.equals(money(input.expectedAmount)) || !input.evidenceReference))) {
      throw new CashOnDeliveryError("COD_NOT_ADJUSTABLE", "Verified recovery must match the outstanding bank remittance shortage.");
    }

    const accounts = await custodyAccounts(cod.collectorDriverId, tx, isQa);
    const original = await tx.ledgerJournal.findUnique({
      where: { id: cod.suspenseJournalId },
      include: { entries: true, reversalJournal: { select: { id: true } } },
    });
    const hasEntry = (id: string, direction: "DEBIT" | "CREDIT", lineCode: string, value: Prisma.Decimal) =>
      original?.entries.filter(e => e.accountId === id && e.direction === direction && e.lineCode === lineCode && e.amount.equals(value)).length === 1;
    const debits = original?.totalDebits ?? new Prisma.Decimal(0);
    const received = debits.sub(amount);
    if (!original || original.reversalJournal || original.reversalOfJournalId ||
        original.type !== "GENERAL" || original.currency !== "ZAR" ||
        original.sourceReference !== `cod:${cod.publicReference}:reconciliation`.toUpperCase() ||
        original.correlationId !== cod.publicReference || !original.totalCredits.equals(debits) ||
        received.isNegative() || debits.greaterThan(cod.cashCollected) ||
        original.entries.length !== (received.isZero() ? 2 : 3) ||
        !hasEntry(accounts.shortageSuspense.id, "DEBIT", "COD_SHORTAGE_SUSPENSE", amount) ||
        !hasEntry(accounts.driverCash.id, "CREDIT", "DRIVER_CUSTODY_RELEASED", debits) ||
        (!received.isZero() && !hasEntry(accounts.platformCash.id, "DEBIT", "PLATFORM_CASH_RECEIVED", received))) {
      throw new CashOnDeliveryError("COD_NOT_ADJUSTABLE", "The original remittance shortage journal is missing, reversed or inconsistent.");
    }

    const debitAccount = input.adjustmentType === "FORGIVE_SHORTAGE"
      ? accounts.platformAdjustment
      : accounts.platformCash;

    const journal = await postLedgerJournalWithinTransaction(tx, {
      idempotencyKey: `cod-adjust:${input.operationId}`,
      type: "GENERAL",
      currency: "ZAR",
      sourceReference: `cod:${cod.publicReference}:adjustment`,
      correlationId: cod.publicReference,
      memo: `Admin adjustment for COD discrepancy (${input.adjustmentType}): ${input.adjustmentReason}`,
      actor: { kind: "USER", userId: input.actorUserId },
      metadata: { codReference: cod.publicReference, adjustmentType: input.adjustmentType, reason: input.adjustmentReason },
      entries: [
        { accountId: debitAccount.id, direction: "DEBIT", amount: amount.toFixed(2), lineCode: input.adjustmentType === "FORGIVE_SHORTAGE" ? "PLATFORM_SHORTAGE_WRITEOFF" : "RECOVERED_CASH_RECEIVED" },
        { accountId: accounts.shortageSuspense.id, direction: "CREDIT", amount: amount.toFixed(2), lineCode: "COD_SHORTAGE_SUSPENSE_CLEARED" },
      ],
    });

    const now = new Date();
    return tx.cashOnDelivery.update({
      where: { id: cod.id },
      data: {
        status: "RECONCILED",
        reconciliationStatus: "RECONCILED",
        adjustmentJournalId: journal.id,
        ...(input.adjustmentType === "RECOVER_FROM_DRIVER" ? {
          cashReconciled: { increment: amount },
          remittanceDiscrepancy: new Prisma.Decimal(0),
          reconciliationJournalId: journal.id,
        } : {}),
        adminAdjustmentReason: input.adjustmentReason,
        adminAdjustmentNotes: input.adjustmentNotes ?? null,
        adminAdjustedByUserId: input.actorUserId,
        adminAdjustedAt: now,
        version: { increment: 1 },
        events: {
          create: {
            operationId: `adjust:${input.operationId}`,
            requestHash,
            eventType: "ADMIN_ADJUSTED",
            actorUserId: input.actorUserId,
            safeEvidence: {
              adjustmentType: input.adjustmentType,
              ...(input.evidenceReference ? { evidenceReference: input.evidenceReference } : {}),
              adjustmentReason: input.adjustmentReason,
              amount: amount.toFixed(2),
              journalId: journal.id,
            },
          },
        },
      },
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  return withLedgerRetry(run);
}

export async function recordCashCollectionFailure(input: { orderId: string; collectorDriverId: string; actorUserId: string; reasonCode: "CUSTOMER_UNAVAILABLE" | "CUSTOMER_REFUSED" | "INSUFFICIENT_CASH" | "AMOUNT_DISPUTE" | "DELIVERY_FAILED" | "OTHER"; operationId: string }) {
  const requestHash = hash({ orderId: input.orderId, collectorDriverId: input.collectorDriverId, reasonCode: input.reasonCode });
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId" = ${input.orderId} FOR UPDATE`);
    if (rows.length !== 1) throw new CashOnDeliveryError("NOT_COD_ORDER", "Order has no COD obligation.");
    const cod = await tx.cashOnDelivery.findUnique({ where: { id: rows[0].id }, include: { order: true } });
    if (!cod || cod.order.currentDriverProfileId !== input.collectorDriverId) throw new CashOnDeliveryError("COD_NOT_READY", "COD cash collection cannot be failed by this collector.");
    const prior = await tx.cashOnDeliveryEvent.findUnique({ where: { operationId: input.operationId } });
    if (prior) { if (prior.cashOnDeliveryId !== cod.id || prior.eventType !== "COLLECTION_FAILED" || prior.actorUserId !== input.actorUserId || prior.requestHash !== requestHash) throw new CashOnDeliveryError("COD_COLLECTION_CONFLICT", "Failure operation conflicts with existing evidence."); return cod; }
    if (cod.status !== "READY_FOR_COLLECTION" || !["IN_TRANSIT", "DELIVERY_ATTEMPTED"].includes(cod.order.status)) throw new CashOnDeliveryError("COD_NOT_READY", "Cash collection failure requires an active delivery.");
    const failed = await tx.cashOnDelivery.update({ where: { id: cod.id }, data: { status: "COLLECTION_FAILED", failureReasonCode: input.reasonCode, version: { increment: 1 }, events: { create: { operationId: input.operationId, requestHash, eventType: "COLLECTION_FAILED", actorUserId: input.actorUserId, safeReasonCode: input.reasonCode } } } });
    await recordCourierCashEventInTx(tx, {
      orderId: cod.orderId,
      orderNumber: cod.order.orderNumber,
      codReference: cod.publicReference,
      sourceEventOperationId: input.operationId,
      eventType: "COLLECTION_FAILED",
    });
    return failed;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** The delivery transaction must check money before consuming the OTP or proof. */
export async function assertCashReadyForDeliveryWithinTransaction(tx: Prisma.TransactionClient, orderId: string, driverProfileId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "CashOnDelivery" WHERE "orderId" = ${orderId} FOR UPDATE`);
  if (!rows.length) return;
  const cod = await tx.cashOnDelivery.findUnique({ where: { orderId }, include: { order: { select: { isQaAcceptance: true } } } });
  if (cod?.reconciliationStatus === "PHYSICAL_DELIVERY_REVIEW_PENDING") throw new CashOnDeliveryError("COD_REVIEW_REQUIRED", "Complete the independent physical-delivery review before delivery completion.");
  if (!cod || !cod.digitalPaid.equals(cod.digitalRequired) || !cod.cashCollected.equals(cod.cashObligation) || cod.collectorDriverId !== driverProfileId || !["COLLECTED", "RECONCILED", "UNDER_RECONCILIATION"].includes(cod.status)) {
    throw new CashOnDeliveryError("COD_COLLECTION_REQUIRED", "Record the exact required cash and verified online deposit before completing this delivery.");
  }
  const proof = await verifiedCodCollectionReceipt(tx, cod, Boolean(cod.isQaAcceptance || cod.order.isQaAcceptance));
  if (!proof) throw new CashOnDeliveryError("COD_COLLECTION_REQUIRED", "The cash collection ledger evidence is missing, reversed or inconsistent. Refer it for reconciliation.");
}
