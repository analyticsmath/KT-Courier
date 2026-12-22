import { prisma } from "@/lib/db/prisma";
import { Prisma } from "@prisma/client";
import { OrderTransitionError } from "@/lib/orders/order-state-machine";
import { courierExternalReceiptSelect, isBoundCourierExternalReceipt } from "@/lib/payments/canonical-external-receipt";
import { verifiedCodCollectionReceipt } from "@/lib/payments/verified-cod-collection-receipt";
import { verifiedFullWalletReceipt } from "@/lib/payments/verified-full-wallet-receipt";
import { verifiedSplitWalletReceipt } from "@/lib/payments/verified-split-wallet-receipt";
import { isHighRiskCashPolicyEvidence } from "@/lib/settings/high-risk-region-policy";

export type CourierPaymentState =
  | "PAID"
  | "DEPOSIT_PAID_CASH_DUE"
  | "CASH_DUE_ON_DELIVERY"
  | "CASH_COLLECTED"
  | "CASH_RECONCILED"
  | "PAYMENT_REQUIRED"
  | "RECONCILIATION_REQUIRED"
  | "UNKNOWN";

export type CourierPaymentReasonCode =
  | "PAYMENT_PENDING"
  | "PAYMENT_LEDGER_RECONCILIATION_REQUIRED"
  | "COD_POLICY_NOT_ACTIVE"
  | "COD_DEPOSIT_PENDING"
  | "CASH_RISK_RESTRICTED"
  | "UNKNOWN";

export type CourierPaymentReadiness = Readonly<{
  status: CourierPaymentState;
  dispatchEligible: boolean;
  paymentReference: string | null;
  /** Verified funding total when dispatch-eligible; otherwise the observed payment row amount (not confirmed). */
  amount: string | null;
  /** A linked marketplace payment covers the whole checkout, not just this delivery. */
  paymentScope?: "MARKETPLACE_CHECKOUT";
  cashDue: string | null;
  reasonCode: CourierPaymentReasonCode | null;
  reasonMessage: string;
}>;

type PaymentEvidence = {
  id?: string;
  provider?: string | null;
  metadata?: unknown;
  publicReference: string;
  status: string;
  amount: { toFixed(n: number): string };
  successLedgerJournalId: string | null;
  successLedgerJournal?: { reversalOfJournalId: string | null; reversalJournal: { id: string } | null } | null;
  reconciliationStatus?: string | null;
};
type CodEvidence = {
  paymentId?: string | null;
  digitalPaid?: { toFixed(n: number): string };
  events?: readonly { eventType?: string; safeEvidence: unknown }[];
  policyMode: string;
  digitalRequired: { toNumber(): number };
  cashObligation: { toFixed(n: number): string };
  cashCollected?: { toFixed(n: number): string };
  status?: string;
};
type CourierOrderPaymentEvidence = {
  pricingSnapshot?: unknown;
  payments: readonly PaymentEvidence[];
  cashOnDelivery: CodEvidence | null;
  fullWalletReceiptVerified?: boolean;
  externalFundingVerified?: boolean;
  splitWalletReceipt?: { amount: Prisma.Decimal; journalId: string } | null;
  cashCollectionReceipt?: { amount: Prisma.Decimal; journalId: string } | null;
  marketplaceStoreOrderBridge: {
    storeOrder: { marketplaceOrder: { payment: PaymentEvidence } };
  } | null;
};

const READINESS_REASON_MESSAGES: Readonly<Record<CourierPaymentReasonCode, string>> = {
  PAYMENT_PENDING:
    "Digital payment has not been verified and posted to the financial ledger. Cannot accept or advance courier fulfilment.",
  PAYMENT_LEDGER_RECONCILIATION_REQUIRED:
    "Payment verification or financial ledger reconciliation is incomplete. Resolve financial reconciliation before accepting or advancing fulfilment.",
  COD_POLICY_NOT_ACTIVE:
    "Cash-on-delivery authorization is not active for this parcel order.",
  COD_DEPOSIT_PENDING:
    "Approved 50% digital deposit payment is not verified in the financial ledger. Parcel cannot be accepted or dispatched until the deposit is confirmed.",
  CASH_RISK_RESTRICTED:
    "Cash payment is excluded for a high-risk pickup or drop-off locality.",
  UNKNOWN:
    "Order payment readiness cannot be verified.",
};

const empty = (
  status: CourierPaymentState,
  reasonCode: CourierPaymentReasonCode | null = status === "UNKNOWN"
    ? "UNKNOWN"
    : status === "RECONCILIATION_REQUIRED"
      ? "PAYMENT_LEDGER_RECONCILIATION_REQUIRED"
      : status === "PAYMENT_REQUIRED"
        ? "PAYMENT_PENDING"
        : null,
  reasonMessage?: string,
): CourierPaymentReadiness =>
  Object.freeze({
    status,
    dispatchEligible: false,
    paymentReference: null,
    amount: null,
    cashDue: null,
    reasonCode,
    reasonMessage:
      reasonMessage ??
      (reasonCode ? READINESS_REASON_MESSAGES[reasonCode] : "Payment verification status recorded."),
  });

function hasHighRiskSnapshot(evidence: CourierOrderPaymentEvidence): boolean {
  if (evidence.cashOnDelivery?.events?.some(event => isHighRiskCashPolicyEvidence(event.safeEvidence))) return true;
  if (
    evidence.pricingSnapshot &&
    typeof evidence.pricingSnapshot === "object" &&
    !Array.isArray(evidence.pricingSnapshot)
  ) {
    const policy = (evidence.pricingSnapshot as Record<string, unknown>).paymentPolicy;
    if (isHighRiskCashPolicyEvidence(policy)) return true;
  }
  return false;
}

function paymentUsesSplitWallet(payment: { metadata?: unknown } | null): boolean {
  return Boolean(payment?.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata) &&
    (payment.metadata as Record<string, unknown>).walletSplit === true);
}

/** Checkout return and provider success flags alone do not release goods. */
export function classifyCourierPayment(evidence: CourierOrderPaymentEvidence): CourierPaymentReadiness {
  const cod = evidence.cashOnDelivery;
  const cashDue = cod ? cod.cashObligation.toFixed(2) : null;
  const payment = evidence.payments[0] ?? evidence.marketplaceStoreOrderBridge?.storeOrder.marketplaceOrder.payment ?? null;
  // A posted receipt still must not release custody while explicitly held,
  // reversed, or missing its separate split-wallet consumption journal.
  const splitWallet = paymentUsesSplitWallet(payment);
  if (payment && (payment.reconciliationStatus === "REQUIRED" ||
      payment.successLedgerJournal?.reversalOfJournalId || payment.successLedgerJournal?.reversalJournal ||
      (payment.status === "SUCCEEDED" && splitWallet && !evidence.splitWalletReceipt) ||
      (payment.status === "SUCCEEDED" && (payment.provider === "MANUAL"
        ? !evidence.fullWalletReceiptVerified : !evidence.externalFundingVerified)))) {
    return Object.freeze({
      ...empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED"),
      paymentReference: payment.publicReference,
      amount: payment.amount.toFixed(2),
      cashDue,
    });
  }
  // The commitment and the deposit event are separate evidence records. A
  // successful deposit must not erase the original no-cash locality decision.
  // Already collected cash remains reconcilable; do not strand custody.
  if (cod && new Prisma.Decimal(cod.cashObligation.toFixed(2)).gt(cod.cashCollected?.toFixed(2) ?? "0.00") && hasHighRiskSnapshot(evidence)) {
    return Object.freeze({
      ...empty("PAYMENT_REQUIRED", "CASH_RISK_RESTRICTED"),
      paymentReference: payment?.publicReference ?? null,
      amount: payment?.amount.toFixed(2) ?? null,
      cashDue,
    });
  }
  if (cod && cod.policyMode !== "FULL_COD" && cod.policyMode !== "DEPOSIT_PLUS_COD") {
    return empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED");
  }
  if (cod?.policyMode === "FULL_COD") {
    if (cod.digitalRequired.toNumber() !== 0 || Number(cod.digitalPaid?.toFixed(2) ?? 0) !== 0) {
      return empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED");
    }
    const collected = new Prisma.Decimal(cod.cashCollected?.toFixed(2) ?? "0.00");
    const obligation = new Prisma.Decimal(cod.cashObligation.toFixed(2));
    const outstanding = obligation.sub(collected);
    // Only a committed, collectible obligation may authorize dispatch.
    // A failed collection or a pending/malformed cash obligation is never a
    // reason to release a parcel for delivery again.
    if (!obligation.isFinite() || !collected.isFinite() || obligation.lessThanOrEqualTo(0) || collected.isNegative() || outstanding.isNegative()) {
      return empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED");
    }
    if (cod.status === "READY_FOR_COLLECTION" && collected.isZero()) {
      return Object.freeze({
        status: "CASH_DUE_ON_DELIVERY",
        dispatchEligible: true,
        paymentReference: null,
        amount: null,
        cashDue: outstanding.toFixed(2),
        reasonCode: null,
        reasonMessage: "Approved full cash-on-delivery obligation; cash balance due on delivery.",
      });
    }
    if (outstanding.isZero() && ["COLLECTED", "RECONCILED", "UNDER_RECONCILIATION"].includes(cod.status ?? "") &&
        evidence.cashCollectionReceipt?.amount.equals(collected)) {
      return Object.freeze({
        status: cod.status === "RECONCILED" ? "CASH_RECONCILED" : "CASH_COLLECTED",
        dispatchEligible: true,
        paymentReference: null,
        amount: collected.toFixed(2),
        cashDue: "0.00",
        reasonCode: null,
        reasonMessage:
          cod.status === "RECONCILED"
            ? "Cash-on-delivery collection reconciled to verified bank remittance."
            : "Cash-on-delivery collected; bank remittance reconciliation pending.",
      });
    }
    if (cod.status === "PENDING") {
      return empty(
        "RECONCILIATION_REQUIRED",
        "COD_POLICY_NOT_ACTIVE",
        READINESS_REASON_MESSAGES.COD_POLICY_NOT_ACTIVE,
      );
    }
    return empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED");
  }
  if (payment?.status === "SUCCEEDED" && payment.successLedgerJournalId) {
    const depositOnly = cod?.policyMode === "DEPOSIT_PLUS_COD";
    if (depositOnly) {
      // A provider success alone cannot activate a deposit-backed COD order.
      // For a wallet split, the exact consumed wallet journal must already be
      // embedded in the COD deposit event by the canonical money transaction.
      const required = new Prisma.Decimal(cod.digitalRequired.toNumber());
      const funded = new Prisma.Decimal(cod.digitalPaid?.toFixed(2) ?? "0.00");
      const provider = new Prisma.Decimal(payment.amount.toFixed(2));
      const outstanding = new Prisma.Decimal(cod.cashObligation.toFixed(2));
      const split = splitWallet;
      const deposited = (cod.events?.find(event => event.eventType === "DEPOSIT_VERIFIED") ?? cod.events?.[0])?.safeEvidence;
      const depositEvidence = deposited && typeof deposited === "object" && !Array.isArray(deposited)
        ? deposited as Record<string, unknown>
        : {};
      const walletAmount = evidence.splitWalletReceipt?.amount ?? new Prisma.Decimal(0);
      const splitMatches = split
        ? walletAmount.greaterThan(0) &&
          provider.add(walletAmount).equals(required) &&
          depositEvidence.walletJournalId === evidence.splitWalletReceipt?.journalId &&
          depositEvidence.walletAmount === walletAmount.toFixed(2) &&
          depositEvidence.providerAmount === provider.toFixed(2)
        : provider.equals(required);
      const collected = new Prisma.Decimal(cod.cashCollected?.toFixed(2) ?? "0.00");
      const isAwaitingCollection = cod.status === "READY_FOR_COLLECTION" && collected.isZero();
      const remainingCash = outstanding.sub(collected);
      const isCashCollectedOrReconciled =
        ["COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status ?? "") &&
        collected.greaterThan(0) &&
        remainingCash.isZero() &&
        evidence.cashCollectionReceipt?.amount.equals(collected);
      if (
        (!isAwaitingCollection && !isCashCollectedOrReconciled) ||
        !cod.paymentId || !payment.id || cod.paymentId !== payment.id ||
        !required.isFinite() || required.lessThanOrEqualTo(0) ||
        !funded.equals(required) || !outstanding.isFinite() || outstanding.lessThanOrEqualTo(0) ||
        !splitMatches
      ) {
        return Object.freeze({
          ...empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED"),
          paymentReference: payment.publicReference,
          amount: payment.amount.toFixed(2),
          cashDue,
        });
      }
      return Object.freeze({
        status: isCashCollectedOrReconciled
          ? cod.status === "RECONCILED"
            ? "CASH_RECONCILED"
            : "CASH_COLLECTED"
          : "DEPOSIT_PAID_CASH_DUE",
        dispatchEligible: true,
        paymentReference: payment.publicReference,
        amount: isCashCollectedOrReconciled
          ? funded.add(collected).toFixed(2)
          : funded.toFixed(2),
        cashDue: isCashCollectedOrReconciled ? "0.00" : cashDue,
        reasonCode: null,
        reasonMessage: isCashCollectedOrReconciled
          ? cod.status === "RECONCILED"
            ? "Approved 50% digital deposit verified and driver cash collection reconciled."
            : "Approved 50% digital deposit verified and driver cash collected; bank remittance reconciliation pending."
          : "Approved 50% digital deposit verified in ledger; remaining cash balance due on delivery.",
      });
    }
    return Object.freeze({
      status: "PAID",
      dispatchEligible: true,
      paymentReference: payment.publicReference,
      amount: new Prisma.Decimal(payment.amount.toFixed(2)).add(
        splitWallet ? (evidence.splitWalletReceipt?.amount ?? 0) : 0,
      ).toFixed(2),
      cashDue,
      reasonCode: null,
      reasonMessage: "Verified digital payment and immutable ledger receipt recorded.",
    });
  }
  if (payment?.status === "SUCCEEDED" && !payment.successLedgerJournalId) {
    return Object.freeze({
      ...empty("RECONCILIATION_REQUIRED", "PAYMENT_LEDGER_RECONCILIATION_REQUIRED"),
      paymentReference: payment.publicReference,
      amount: payment.amount.toFixed(2),
      cashDue,
    });
  }
  if (cod?.policyMode === "DEPOSIT_PLUS_COD") {
    return Object.freeze({
      ...empty("PAYMENT_REQUIRED", hasHighRiskSnapshot(evidence) ? "CASH_RISK_RESTRICTED" : "COD_DEPOSIT_PENDING"),
      paymentReference: payment?.publicReference ?? null,
      amount: payment?.amount.toFixed(2) ?? null,
      cashDue,
    });
  }
  return Object.freeze({
    ...empty("PAYMENT_REQUIRED", hasHighRiskSnapshot(evidence) ? "CASH_RISK_RESTRICTED" : "PAYMENT_PENDING"),
    paymentReference: payment?.publicReference ?? null,
    amount: payment?.amount.toFixed(2) ?? null,
    cashDue,
  });
}

const financialPaymentSelect = {
  id: true,
  metadata: true,
  publicReference: true,
  status: true,
  amount: true,
  successLedgerJournalId: true,
  reconciliationStatus: true,
  provider: true,
  currency: true,
  creationIdempotencyKey: true,
  subjectType: true,
  orderId: true,
  marketplaceCheckoutId: true,
  marketplaceOrderId: true,
  isQaAcceptance: true,
  successLedgerJournal: { select: courierExternalReceiptSelect },
} as const;

/** One bounded, ownership-independent admin/dispatch read from canonical order and payment links. */
export async function listCourierPaymentReadiness(
  orderIds: readonly string[],
  db: Pick<Prisma.TransactionClient, "order" | "ledgerJournal"> = prisma,
): Promise<Map<string, CourierPaymentReadiness>> {
  if (!orderIds.length) return new Map();
  const orders = await db.order.findMany({
    where: { id: { in: [...new Set(orderIds)] } },
    select: {
      id: true,
      orderNumber: true,
      customerId: true,
      storeId: true,
      priceEstimate: true,
      pricingSnapshot: true,
      isQaAcceptance: true,
      cashOnDelivery: {
        select: {
          paymentId: true,
          isQaAcceptance: true, publicReference: true, collectorDriverId: true, collectedAt: true,
          collectionOperationId: true, collectionJournalId: true,
          policyMode: true, digitalRequired: true, digitalPaid: true, cashObligation: true, cashCollected: true, status: true,
          events: {
            where: { eventType: { in: ["DEPOSIT_VERIFIED", "COMMITTED"] } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 2,
            select: { eventType: true, safeEvidence: true },
          },
        },
      },
      payments: {
        where: { subjectType: "COURIER_ORDER" },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: financialPaymentSelect,
      },
      marketplaceStoreOrderBridge: {
        select: {
          storeOrder: {
            select: {
              marketplaceOrder: { select: {
                id: true, digitalRequired: true,
                checkout: { select: { id: true, publicReference: true, customerUserId: true } },
                payment: { select: financialPaymentSelect },
              } },
            },
          },
        },
      },
    },
  });
  // One bounded receipt lookup per distinct split payment (shared parent
  // marketplace orders can have multiple courier bridges). Reuse the same
  // transaction client so freshly consumed wallet funds are visible during
  // automatic acceptance. Missing/reversed/foreign receipts fail closed.
  const splitReceipts = new Map<string, ReturnType<typeof verifiedSplitWalletReceipt>>();
  const fullWalletReceipts = new Map<string, ReturnType<typeof verifiedFullWalletReceipt>>();
  const byId = new Map(await Promise.all(orders.map(async order => {
    const parent = order.marketplaceStoreOrderBridge?.storeOrder.marketplaceOrder;
    const payment = order.payments[0] ?? parent?.payment ?? null;
    // A courier bridge's buyer funds the marketplace checkout, not the
    // vendor's own parcel wallet. Resolve the subject from original persisted
    // ownership, never from the wallet metadata asserted by the payment.
    const directOwnerId = order.storeId ?? order.customerId;
    const checkout = parent?.checkout;
    const boundToOriginalSubject = order.payments.length
      ? payment?.subjectType === "COURIER_ORDER" && payment.orderId === order.id
      : Boolean(parent && checkout && payment?.subjectType === "MARKETPLACE_CHECKOUT" &&
          payment.marketplaceCheckoutId === checkout.id && payment.marketplaceOrderId === parent.id);
    const sameFundingScope = Boolean(boundToOriginalSubject && payment &&
      Boolean(payment.isQaAcceptance) === Boolean(order.isQaAcceptance));
    const required = order.payments.length ? order.cashOnDelivery?.digitalRequired ?? order.priceEstimate : parent?.digitalRequired;
    const subject = order.payments.length
      ? boundToOriginalSubject && directOwnerId
        ? { id: order.id, reference: order.orderNumber, ownerType: order.storeId ? "STORE" as const : "CUSTOMER" as const, ownerId: directOwnerId }
        : null
      : boundToOriginalSubject && checkout?.customerUserId
        ? { id: checkout.id, reference: checkout.publicReference, ownerType: "CUSTOMER" as const, ownerId: checkout.customerUserId }
        : null;
    let fullWalletReceiptVerified = false;
    if (payment?.status === "SUCCEEDED" && payment.provider === "MANUAL" && subject && sameFundingScope) {
      if (required && payment.amount.equals(required)) {
        let proof = fullWalletReceipts.get(payment.id);
        if (!proof) {
          proof = verifiedFullWalletReceipt(db, payment, subject).catch(() => false);
          fullWalletReceipts.set(payment.id, proof);
        }
        fullWalletReceiptVerified = await proof;
      }
    }
    let splitWalletReceipt: Awaited<ReturnType<typeof verifiedSplitWalletReceipt>> = null;
    const metadata = payment?.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata) ? payment.metadata as Record<string, unknown> : {};
    if (payment?.status === "SUCCEEDED" && paymentUsesSplitWallet(payment) && sameFundingScope && subject &&
        metadata.walletOwnerType === subject.ownerType && metadata.walletOwnerId === subject.ownerId) {
      let proof = splitReceipts.get(payment.id);
      if (!proof) {
        proof = verifiedSplitWalletReceipt(db, payment).catch(() => null);
        splitReceipts.set(payment.id, proof);
      }
      splitWalletReceipt = await proof;
    }
    // Verify the exact external portion plus any consumed wallet balance
    // against the frozen parcel quote, deposit, or original buyer checkout.
    const externalFundingVerified = Boolean(payment?.status === "SUCCEEDED" && sameFundingScope && required &&
      payment.provider !== "MANUAL" && isBoundCourierExternalReceipt(payment) &&
      payment.amount.add(splitWalletReceipt?.amount ?? 0).equals(required));
    const cod = order.cashOnDelivery;
    const cashCollectionReceipt = cod && ["COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status)
      ? await verifiedCodCollectionReceipt(db, cod, Boolean(cod.isQaAcceptance || order.isQaAcceptance))
      : null;
    const readiness = classifyCourierPayment({ ...order, fullWalletReceiptVerified, externalFundingVerified, splitWalletReceipt, cashCollectionReceipt });
    return [order.id, !order.payments.length && payment
      ? Object.freeze({ ...readiness, paymentScope: "MARKETPLACE_CHECKOUT" as const })
      : readiness] as const;
  })));
  return new Map(orderIds.map((id) => [id, byId.get(id) ?? empty("UNKNOWN", "UNKNOWN")]));
}

export async function getCourierPaymentReadiness(
  orderId: string,
  db: Pick<Prisma.TransactionClient, "order" | "ledgerJournal"> = prisma,
): Promise<CourierPaymentReadiness> {
  const states = await listCourierPaymentReadiness([orderId], db);
  return states.get(orderId) ?? empty("UNKNOWN", "UNKNOWN");
}

export const COURIER_PAYMENT_GATED_STATUSES = [
  "CONFIRMED",
  "PICKUP_SCHEDULED",
  "PICKED_UP",
  "IN_TRANSIT",
  "IN_PROGRESS",
  "DELIVERY_ATTEMPTED",
  "DELIVERED",
  "COMPLETED",
] as const;

export function isCourierProgressStatus(status: string): boolean {
  return (COURIER_PAYMENT_GATED_STATUSES as readonly string[]).includes(status);
}

/**
 * Central acceptance & fulfilment payment gate.
 * Admin overrides cannot accept/confirm or advance unpaid digital or deposit-COD bookings.
 * Cancellation/failure remain available without funding.
 */
export function requirePaymentBeforeCourierProgress(
  toStatus: string,
  readiness: Pick<CourierPaymentReadiness, "dispatchEligible" | "status"> &
    Partial<Pick<CourierPaymentReadiness, "reasonCode" | "reasonMessage">>,
): void {
  if (!isCourierProgressStatus(toStatus)) return;
  // Collection may be pending at pickup, never at final handover. The
  // delivery transaction additionally verifies the driver and cash journal.
  if ((toStatus === "DELIVERED" || toStatus === "COMPLETED") &&
      (readiness.status === "DEPOSIT_PAID_CASH_DUE" || readiness.status === "CASH_DUE_ON_DELIVERY")) {
    throw new OrderTransitionError(
      "Record the exact outstanding cash before completing delivery.",
      "FORBIDDEN", "COD_COLLECTION_REQUIRED",
    );
  }
  if (!readiness.dispatchEligible) {
    const fallbackCode: CourierPaymentReasonCode =
      readiness.status === "RECONCILIATION_REQUIRED"
        ? "PAYMENT_LEDGER_RECONCILIATION_REQUIRED"
        : readiness.status === "UNKNOWN"
          ? "UNKNOWN"
          : "PAYMENT_PENDING";
    const reasonCode = readiness.reasonCode ?? fallbackCode;
    const message =
      readiness.reasonMessage?.trim() ||
      READINESS_REASON_MESSAGES[reasonCode];
    throw new OrderTransitionError(message, "FORBIDDEN", reasonCode);
  }
}

export async function assertCourierOrderTransitionFundingInTx(
  tx: Pick<Prisma.TransactionClient, "order" | "ledgerJournal">,
  orderId: string,
  toStatus: string,
): Promise<CourierPaymentReadiness | null> {
  if (!isCourierProgressStatus(toStatus)) return null;
  const readiness = await getCourierPaymentReadiness(orderId, tx);
  requirePaymentBeforeCourierProgress(toStatus, readiness);
  return readiness;
}
