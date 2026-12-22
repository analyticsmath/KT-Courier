import { Prisma } from "@prisma/client";
import { courierExternalReceiptSelect, isBoundCourierExternalReceipt } from "@/lib/payments/canonical-external-receipt";
import { verifiedFullWalletReceipt } from "@/lib/payments/verified-full-wallet-receipt";
import { verifiedCodCollectionReceipt, type CodCollectionEvidence } from "@/lib/payments/verified-cod-collection-receipt";
import { verifiedSplitWalletReceipt } from "@/lib/payments/verified-split-wallet-receipt";
import { isHighRiskCashPolicyEvidence } from "@/lib/settings/high-risk-region-policy";

type SplitDbClient = Pick<
  Prisma.TransactionClient,
  "order" | "cashOnDelivery" | "payment" | "ledgerJournal"
>;

export type CourierPaymentSplitSummary = Readonly<{
  mode: "DIGITAL_ONLY" | "FULL_COD" | "DEPOSIT_PLUS_COD";
  orderNumber: string;
  paymentReference: string | null;
  totalZar: string;
  depositPaidZar: string;
  walletPaidZar: string;
  providerPaidZar: string;
  cashDueZar: string;
  cashCollectedZar: string;
  paymentConfirmedTitle: string;
  paymentConfirmedBody: string;
  acceptanceTitle: string;
  acceptanceBody: string;
  adminPaidTitle: string;
  adminPaidSummary: string;
  adminAcceptedSummary: string;
}>;

/** Reconstruct current collection state for delayed/retried notifications.
 * Never ask for the original cash twice, or mark cash collected on a row alone. */
async function describeCashTerms(db: SplitDbClient, cod: CodCollectionEvidence, qa: boolean) {
  if (cod.status === "READY_FOR_COLLECTION" && cod.cashCollected.isZero() && cod.cashObligation.greaterThan(0)) {
    const due = cod.cashObligation.toFixed(2);
    return {
      cashDueZar: due, cashCollectedZar: "0.00",
      label: `R${due} cash due`,
      message: `R${due} cash is due to the driver at delivery.`,
    };
  }
  const receipt = await verifiedCodCollectionReceipt(db, cod, qa);
  if (!receipt) return null;
  const collected = receipt.amount.toFixed(2);
  return {
    cashDueZar: "0.00", cashCollectedZar: collected,
    label: `R${collected} cash collected`,
    message: `R${collected} cash was recorded by the driver; no cash balance is due. Driver bank remittance is tracked separately.`,
  };
}

/**
 * Single authoritative builder for customer and admin payment/acceptance copy.
 * All monetary figures are derived exclusively from persisted database records
 * (`Order`, `CashOnDelivery`, `Payment`, and `LedgerJournal`), never caller input.
 */
export async function describeCourierOrderPaymentSplitFromDb(
  db: SplitDbClient,
  orderId: string,
  paymentReference?: string | null,
): Promise<CourierPaymentSplitSummary | null> {
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      customerId: true,
      storeId: true,
      isQaAcceptance: true,
      pricingSnapshot: true,
      cashOnDelivery: {
        select: {
          paymentId: true,
          publicReference: true,
          isQaAcceptance: true,
          cashCollected: true,
          collectorDriverId: true,
          collectionOperationId: true,
          collectionJournalId: true,
          collectedAt: true,
          policyMode: true,
          status: true,
          authoritativePayable: true,
          digitalRequired: true,
          digitalPaid: true,
          cashObligation: true,
          events: {
            where: { eventType: { in: ["DEPOSIT_VERIFIED", "COMMITTED"] } },
            take: 2,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { eventType: true, safeEvidence: true },
          },
        },
      },
      payments: {
        where: {
          subjectType: "COURIER_ORDER",
          status: "SUCCEEDED",
          successLedgerJournalId: { not: null },
          ...(paymentReference ? { publicReference: paymentReference } : {}),
        },
        orderBy: [{ succeededAt: "desc" }, { createdAt: "desc" }],
        take: 1,
        select: {
          id: true,
          publicReference: true,
          provider: true,
          currency: true,
          status: true,
          creationIdempotencyKey: true,
          subjectType: true,
          orderId: true,
          isQaAcceptance: true,
          amount: true,
          metadata: true,
          successLedgerJournalId: true,
          successLedgerJournal: { select: courierExternalReceiptSelect },
        },
      },
    },
  });

  if (!order) return null;

  const cod = order.cashOnDelivery;
  const payment = paymentReference
    ? order.payments.find((p) => p.publicReference === paymentReference)
    : order.payments[0];

  if (cod?.policyMode === "FULL_COD") {
    // Acceptance on cash terms is not a digital payment confirmation.
    if (paymentReference ||
        !["READY_FOR_COLLECTION", "COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status) ||
        !cod.digitalRequired.isZero() || !cod.digitalPaid.isZero() || !cod.cashObligation.greaterThan(0)) return null;
    const pricingPolicy =
      order.pricingSnapshot &&
      typeof order.pricingSnapshot === "object" &&
      !Array.isArray(order.pricingSnapshot)
        ? (order.pricingSnapshot as Record<string, unknown>).paymentPolicy
        : null;
    if (
      isHighRiskCashPolicyEvidence(pricingPolicy) ||
      cod.events.some((ev) => isHighRiskCashPolicyEvidence(ev.safeEvidence)) ||
      cod.status === "CANCELLED"
    ) {
      throw new Error("HIGH_RISK_OR_CANCELLED_COD");
    }

    const cash = await describeCashTerms(db, cod, Boolean(cod.isQaAcceptance || order.isQaAcceptance));
    if (!cash) return null;
    const totalZar = cod.authoritativePayable.toFixed(2);
    const acceptanceBody = `Your parcel order ${order.orderNumber} was accepted under approved cash-on-delivery terms. ${cash.message} Check your KT Couriers account for current progress.`;

    return Object.freeze({
      mode: "FULL_COD",
      orderNumber: order.orderNumber,
      paymentReference: null,
      totalZar,
      depositPaidZar: "0.00",
      walletPaidZar: "0.00",
      providerPaidZar: "0.00",
      cashDueZar: cash.cashDueZar,
      cashCollectedZar: cash.cashCollectedZar,
      paymentConfirmedTitle: `KT Couriers: cash terms recorded for ${order.orderNumber}`,
      paymentConfirmedBody: acceptanceBody,
      acceptanceTitle: `KT Couriers: order ${order.orderNumber} accepted (${cash.label})`,
      acceptanceBody,
      adminPaidTitle: `Full COD order ${order.orderNumber} (${cash.label})`,
      adminPaidSummary: `Full COD parcel ${order.orderNumber} accepted under approved cash terms. ${cash.message}`,
      adminAcceptedSummary: `Approved full COD parcel ${order.orderNumber} moved to CONFIRMED. ${cash.message}`,
    });
  }

  // A missing or reversed receipt is not a full payment; never fall back to
  // a different successful attempt or to the original (possibly discounted) quote.
  if (!payment?.successLedgerJournalId || !payment.successLedgerJournal ||
      payment.status !== "SUCCEEDED" || payment.subjectType !== "COURIER_ORDER" || payment.orderId !== order.id ||
      payment.isQaAcceptance !== order.isQaAcceptance ||
      payment.successLedgerJournal.reversalOfJournalId || payment.successLedgerJournal.reversalJournal) return null;
  const ownerId = order.storeId ?? order.customerId;
  const ownerType = order.storeId ? "STORE" as const : "CUSTOMER" as const;
  const meta =
    payment.metadata &&
    typeof payment.metadata === "object" &&
    !Array.isArray(payment.metadata)
      ? (payment.metadata as Record<string, unknown>)
      : {};
  let walletPaid = new Prisma.Decimal(0);
  let providerPaid = payment.amount;
  if (payment.provider === "MANUAL") {
    if (!ownerId || !await verifiedFullWalletReceipt(db, payment, { id: order.id, reference: order.orderNumber, ownerType, ownerId }).catch(() => false)) return null;
    walletPaid = payment.amount;
    providerPaid = new Prisma.Decimal(0);
  } else if (!isBoundCourierExternalReceipt(payment)) {
    return null;
  } else if (meta.walletSplit === true) {
    if (!ownerId || meta.walletOwnerType !== ownerType || meta.walletOwnerId !== ownerId) return null;
    // The wallet portion counts only after its exact reservation was consumed
    // into the unreversed, ownership-matched financial journal.
    const receipt = await verifiedSplitWalletReceipt(db, payment).catch(() => null);
    if (!receipt) return null;
    walletPaid = receipt.amount;
    if (cod?.policyMode === "DEPOSIT_PLUS_COD") {
      const deposit = cod.events.find(event => event.eventType === "DEPOSIT_VERIFIED")?.safeEvidence;
      if (!deposit || typeof deposit !== "object" || Array.isArray(deposit) ||
          (deposit as Record<string, unknown>).walletJournalId !== receipt.journalId ||
          (deposit as Record<string, unknown>).walletAmount !== walletPaid.toFixed(2) ||
          (deposit as Record<string, unknown>).providerAmount !== providerPaid.toFixed(2)) return null;
    }
  }

  const totalDigitallyVerified = walletPaid.add(providerPaid);

  if (cod?.policyMode === "DEPOSIT_PLUS_COD") {
    const cashDue = cod.cashObligation;
    if (cod.paymentId !== payment.id ||
        !["READY_FOR_COLLECTION", "COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status) ||
        !cod.digitalPaid.equals(cod.digitalRequired) ||
        !totalDigitallyVerified.equals(cod.digitalPaid) ||
        !cod.digitalPaid.greaterThan(0) || !cashDue.greaterThan(0)) return null;
    const cash = await describeCashTerms(db, cod, Boolean(cod.isQaAcceptance || order.isQaAcceptance));
    if (!cash) return null;
    const depositPaid = cod.digitalPaid;
    const depositPaidZar = depositPaid.toFixed(2);
    const totalZar = cod.authoritativePayable.toFixed(2);

    const breakdownNote =
      walletPaid.greaterThan(0) && providerPaid.greaterThan(0)
        ? ` (R${walletPaid.toFixed(2)} wallet + R${providerPaid.toFixed(2)} online)`
        : walletPaid.greaterThan(0) && providerPaid.isZero()
          ? " via wallet balance"
          : " in the financial ledger";

    const paymentConfirmedBody = `Your R${depositPaidZar} deposit${breakdownNote} for parcel order ${order.orderNumber} was verified. ${cash.message}`;
    const acceptanceBody = `Your parcel order ${order.orderNumber} was accepted with your verified R${depositPaidZar} deposit. ${cash.message} Check your KT Couriers account for current progress.`;

    return Object.freeze({
      mode: "DEPOSIT_PLUS_COD",
      orderNumber: order.orderNumber,
      paymentReference: payment?.publicReference ?? paymentReference ?? null,
      totalZar,
      depositPaidZar,
      walletPaidZar: walletPaid.toFixed(2),
      providerPaidZar: providerPaid.toFixed(2),
      cashDueZar: cash.cashDueZar,
      cashCollectedZar: cash.cashCollectedZar,
      paymentConfirmedTitle: `KT Couriers: R${depositPaidZar} deposit confirmed for ${order.orderNumber} (${cash.label})`,
      paymentConfirmedBody,
      acceptanceTitle: `KT Couriers: order ${order.orderNumber} accepted (${cash.label})`,
      acceptanceBody,
      adminPaidTitle: `Parcel deposit verified (${order.orderNumber}: R${depositPaidZar} paid, ${cash.label})`,
      adminPaidSummary: `50/50 COD deposit R${depositPaidZar} verified${breakdownNote} (ref ${payment.publicReference}). ${cash.message}`,
      adminAcceptedSummary: `50/50 COD parcel ${order.orderNumber} accepted after R${depositPaidZar} deposit (${payment.publicReference}). ${cash.message}`,
    });
  }

  if (!totalDigitallyVerified.greaterThan(0)) return null;
  const paidZar = totalDigitallyVerified.toFixed(2);

  const digitalBreakdown =
    walletPaid.greaterThan(0) && providerPaid.greaterThan(0)
      ? ` (R${walletPaid.toFixed(2)} wallet + R${providerPaid.toFixed(2)} online)`
      : "";

  const payRefLabel = payment?.publicReference ?? order.orderNumber;
  return Object.freeze({
    mode: "DIGITAL_ONLY",
    orderNumber: order.orderNumber,
    paymentReference: payment?.publicReference ?? paymentReference ?? null,
    totalZar: paidZar,
    depositPaidZar: paidZar,
    walletPaidZar: walletPaid.toFixed(2),
    providerPaidZar: providerPaid.toFixed(2),
    cashDueZar: "0.00",
    cashCollectedZar: "0.00",
    paymentConfirmedTitle: `KT Couriers: payment confirmed for ${order.orderNumber}`,
    paymentConfirmedBody: `Full digital payment of R${paidZar}${digitalBreakdown} for parcel order ${order.orderNumber} has been verified and recorded in the financial ledger.`,
    acceptanceTitle: `KT Couriers: order ${order.orderNumber} accepted`,
    acceptanceBody: `Your parcel order ${order.orderNumber} has full verified digital payment (R${paidZar}) and was accepted for driver dispatch. Check your KT Couriers account for live progress.`,
    adminPaidTitle: `Parcel order paid (${payRefLabel})`,
    adminPaidSummary: `Verified full digital payment of R${paidZar}${digitalBreakdown} (${payRefLabel}) in ledger.`,
    adminAcceptedSummary: `Full digital payment ${payRefLabel} (R${paidZar}) verified in ledger; parcel moved to CONFIRMED.`,
  });
}
