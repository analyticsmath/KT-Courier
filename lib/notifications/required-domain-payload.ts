import { collectionBookingNotice, orderCollectionFulfilmentBlock } from "@/lib/services/collection-slot-fulfilment";
import { COLLECTION_SLOT_MS } from "@/lib/client-platform/collection-schedule";
import type { Prisma } from "@prisma/client";
import { hasVerifiedRecoveryReceiptForNotification } from "@/lib/payments/verified-parcel-receipt";
import { NotificationPolicyError } from "./contracts";
import { resolveOperationalDomainPayload } from "./operational-domain-payload";
import { resolveStoreReadinessNoticePayload } from "./store-readiness-notice";
import { resolveCourierBookingRecipient } from "./courier-booking-recipient";
import { resolveCourierCashPayload } from "./courier-cash-payload";
import { canReceiveConversationUpdate } from "@/lib/client-platform/conversations.service";
import { describeCourierOrderPaymentSplitFromDb } from "@/lib/services/courier-payment-split-summary";

type Intent = { sourceAuthority: string; eventType: string; aggregateReference: string; operationId: string; safePayload: unknown };
const unsupported = (): never => { throw new NotificationPolicyError("CLIENT_NOTIFICATION_SOURCE_NOT_SUPPORTED"); };
const invalid = (): never => { throw new NotificationPolicyError("CLIENT_NOTIFICATION_SOURCE_EVIDENCE_INVALID"); };
const requireOperation = (intent: Intent, operationId: string) => { if (intent.operationId !== operationId) invalid(); };
const statusText = (status: string) => status.replaceAll("_", " ").toLowerCase();
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// A payment failure is evidence about one attempt. A request to retry must
// additionally be valid for the current booking at publication and at send.
function paymentWindow(order: { status: string; payments: unknown[]; paymentDueAt: Date | null }) {
  if (order.status !== "PENDING" || order.payments.length > 0 ||
      (order.paymentDueAt && order.paymentDueAt.getTime() <= Date.now())) {
    throw new NotificationPolicyError("CLIENT_NOTIFICATION_EVENT_SUPERSEDED");
  }
  if (!order.paymentDueAt) return invalid();
  const paymentDeadline = new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg", dateStyle: "medium", timeStyle: "short",
  }).format(order.paymentDueAt) + " SAST";
  return { paymentDeadline, paymentDeadlineIso: order.paymentDueAt.toISOString() };
}

/** Destinations and recipient IDs are always reconstructed from canonical ownership. */
export async function resolveRequiredDomainPayload(db: Prisma.TransactionClient, intent: Intent): Promise<Record<string, unknown>> {
  const raw = object(intent.safePayload);
  if (intent.sourceAuthority === "COURIER_ORDER"
    && ["COURIER_CASH_COLLECTED", "COURIER_CASH_COLLECTION_FAILED"].includes(intent.eventType)) {
    return resolveCourierCashPayload(db, intent);
  }
  if (["DISPATCH", "WITHDRAWAL", "STORE_EARNINGS", "DRIVER_EARNINGS"].includes(intent.sourceAuthority)) return resolveOperationalDomainPayload(db, intent);
  if (intent.sourceAuthority === "STORE_READINESS") {
    if (intent.eventType !== "STORE_CHECKOUT_READINESS_LOST") return unsupported();
    const notice = await resolveStoreReadinessNoticePayload(db, intent);
    return { ...notice, storeActionRoute: `/store/get-started?storeId=${encodeURIComponent(intent.aggregateReference)}` };
  }
  if (intent.sourceAuthority === "CONVERSATION") {
    if (intent.eventType !== "CONVERSATION_MESSAGE_RECEIVED" || typeof raw.sourceEventId !== "string" || typeof raw.recipientUserId !== "string") return invalid();
    requireOperation(intent, `conversation-message-notification:${raw.sourceEventId}:${raw.recipientUserId}`);
    const message = await db.platformConversationMessage.findUnique({ where: { id: raw.sourceEventId }, select: { conversationId: true, senderUserId: true } });
    if (!message || message.conversationId !== intent.aggregateReference || message.senderUserId === raw.recipientUserId || !await canReceiveConversationUpdate(db, raw.recipientUserId, message.conversationId)) return invalid();
    return { actorUserId: raw.recipientUserId };
  }
  if (intent.sourceAuthority === "ACCOUNT") {
    if (intent.eventType !== "ACCOUNT_EMAIL_VERIFIED" && intent.eventType !== "STORE_EMAIL_VERIFIED") return unsupported();
    requireOperation(intent, `account-welcome:${intent.aggregateReference}`);
    const user = await db.user.findUnique({
      where: { id: intent.aggregateReference },
      select: { id: true, status: true, emailVerifiedAt: true, role: true },
    });
    if (!user || user.status !== "ACTIVE" || !user.emailVerifiedAt) return invalid();
    if (intent.eventType === "STORE_EMAIL_VERIFIED" && user.role !== "STORE") return invalid();
    return { actorUserId: user.id };
  }
  if (intent.sourceAuthority === "LEGACY_ORDER") {
    const order = await db.order.findUnique({ where: { id: intent.aggregateReference }, select: { id: true, customerId: true, orderNumber: true, storeId: true } });
    if (!order) return invalid();
    const recipient = await resolveCourierBookingRecipient(db, order);
    if (intent.eventType === "ORDER_CONFIRMED") {
      requireOperation(intent, `legacy-order-confirmed:${intent.aggregateReference}`);
      return recipient;
    }
    if (intent.eventType === "ORDER_STATUS_CHANGED") {
      const prefix = "legacy-order-status-history:";
      if (!intent.operationId.startsWith(prefix)) return invalid();
      const history = await db.orderStatusHistory.findUnique({ where: { id: intent.operationId.slice(prefix.length) } });
      if (!history || history.orderId !== intent.aggregateReference) return invalid();
      return { ...recipient, status: statusText(history.status) };
    }
    return unsupported();
  }
  if (intent.sourceAuthority === "COURIER_ORDER") {
    const order = await db.order.findUnique({
      where: { id: intent.aggregateReference },
      select: {
        id: true,
        customerId: true,
        storeId: true,
        orderNumber: true,
        status: true,
        paymentDueAt: true,
        scheduledFor: true, custodyEstablishedAt: true, marketplaceStoreOrderBridge: { select: { id: true } },
        payments: {
          where: {
            subjectType: "COURIER_ORDER", status: "SUCCEEDED", successLedgerJournalId: { not: null },
            ...(intent.eventType === "COURIER_PAYMENT_CONFIRMED" && typeof raw.paymentReference === "string"
              ? { publicReference: raw.paymentReference } : {}),
          },
          orderBy: [{ succeededAt: "desc" }, { createdAt: "desc" }],
          take: 1,
          select: { publicReference: true },
        },
        cashOnDelivery: {
          select: {
            policyMode: true,
            status: true,
            digitalRequired: true,
            digitalPaid: true,
            cashObligation: true,
          },
        },
      },
    });
    if (!order) return invalid();
    const recipient = await resolveCourierBookingRecipient(db, order);
    if (intent.eventType === "COURIER_BOOKING_PENDING_PAYMENT") {
      requireOperation(intent, `courier-booking-pending:${order.id}`);
      return { ...recipient, ...paymentWindow(order) };
    }
    if (intent.eventType === "COURIER_PAYMENT_CONFIRMED") {
      const paymentRef = typeof raw.paymentReference === "string" ? raw.paymentReference : order.payments[0]?.publicReference;
      if (!paymentRef || !order.payments.some((p) => p.publicReference === paymentRef)) return invalid();
      requireOperation(intent, `courier-payment-confirmed:${order.id}:${paymentRef}`);
      if (order.cashOnDelivery?.policyMode === "DEPOSIT_PLUS_COD") {
        const cod = order.cashOnDelivery;
        if (
          !["READY_FOR_COLLECTION", "COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status) ||
          !cod.digitalPaid.equals(cod.digitalRequired) ||
          cod.cashObligation.lessThanOrEqualTo(0)
        ) {
          return invalid();
        }
      }
      const split = await describeCourierOrderPaymentSplitFromDb(db, order.id, paymentRef).catch(() => null);
      if (!split) return invalid();
      return { ...recipient, paymentSummary: split.paymentConfirmedBody };
    }
    if (intent.eventType === "COURIER_ACCEPTED") {
      requireOperation(intent, `courier-accepted:${order.id}`);
      const hasAcceptedHistory =
        order.status !== "PENDING" && order.status !== "CANCELLED"
          ? true
          : Boolean(
              await db.orderStatusHistory.findFirst({
                where: { orderId: order.id, status: "CONFIRMED" },
                select: { id: true },
              }),
            );
      if (!hasAcceptedHistory) return invalid();
      const cod = order.cashOnDelivery;
      if (cod?.policyMode === "DEPOSIT_PLUS_COD") {
        if (
          order.payments.length === 0 ||
          !["READY_FOR_COLLECTION", "COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status) ||
          !cod.digitalPaid.equals(cod.digitalRequired)
        ) {
          return invalid();
        }
      } else if (cod?.policyMode === "FULL_COD") {
        if (
          !cod.digitalRequired.isZero() ||
          cod.cashObligation.lessThanOrEqualTo(0) ||
          !["READY_FOR_COLLECTION", "COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"].includes(cod.status)
        ) {
          return invalid();
        }
      } else if (order.payments.length === 0) {
        return invalid();
      }
      const split = await describeCourierOrderPaymentSplitFromDb(db, order.id).catch(() => null);
      if (!split) return invalid();
      const notice = collectionBookingNotice(order);
      const acceptanceSummary = notice && orderCollectionFulfilmentBlock(order, "DISPATCH")
        ? `Your parcel order ${order.orderNumber} was accepted. ${notice}`
        : split.acceptanceBody;
      return { ...recipient, acceptanceSummary };
    }
    if (intent.eventType === "COURIER_PAYMENT_FAILED") {
      const historyId = typeof raw.sourceEventId === "string" ? raw.sourceEventId : null;
      if (!historyId) return invalid();
      const history = await db.paymentStatusHistory.findUnique({
        where: { id: historyId },
        select: { toStatus: true, payment: { select: { orderId: true } } },
      });
      if (!history || history.payment.orderId !== order.id || !["FAILED", "CANCELLED", "EXPIRED"].includes(history.toStatus)) {
        return invalid();
      }
      requireOperation(intent, `courier-payment-failed:${order.id}:${historyId}`);
      return { ...recipient, ...paymentWindow(order) };
    }
    if (intent.eventType === "COURIER_COLLECTION_RESCHEDULED") {
      if (typeof raw.sourceEventId !== "string" || typeof raw.scheduledFor !== "string") return invalid();
      requireOperation(intent, `courier-collection-rescheduled:${raw.sourceEventId}`);
      const history = await db.orderStatusHistory.findUnique({ where: { id: raw.sourceEventId } });
      if (!history || history.orderId !== order.id || history.note !== "Collection rescheduled to " + raw.scheduledFor) return invalid();
      // Rescheduling A → B → A must not revive a delayed notification for
      // the first A. A matching time alone cannot identify the current change.
      const latestChange = await db.notificationEventIntent.findFirst({
        where: { sourceAuthority: "COURIER_ORDER", eventType: intent.eventType, aggregateReference: order.id },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { operationId: true },
      });
      if (latestChange?.operationId !== intent.operationId ||
          !["PENDING", "CONFIRMED", "PICKUP_SCHEDULED"].includes(order.status) ||
          !order.scheduledFor || order.scheduledFor.toISOString() !== raw.scheduledFor ||
          order.scheduledFor.getTime() + COLLECTION_SLOT_MS <= Date.now()) {
        throw new NotificationPolicyError("CLIENT_NOTIFICATION_EVENT_SUPERSEDED");
      }
      return { ...recipient, collectionEndsAtIso: new Date(order.scheduledFor.getTime() + COLLECTION_SLOT_MS).toISOString(),
        collectionTime: new Intl.DateTimeFormat("en-ZA", { timeZone: "Africa/Johannesburg", dateStyle: "medium", timeStyle: "short" }).format(order.scheduledFor) + " SAST" };
    }
    if (intent.eventType === "COURIER_UNPAID_CANCELLED") {
      requireOperation(intent, `courier-unpaid-cancelled:${order.id}`);
      if (order.status !== "CANCELLED") return invalid();
      return recipient;
    }
    return unsupported();
  }
  if (intent.sourceAuthority === "MARKETPLACE") {
    const order = await db.marketplaceOrder.findUnique({ where: { id: intent.aggregateReference }, include: { checkout: { select: { publicReference: true, customerUserId: true } } } });
    if (!order || intent.eventType !== "MARKETPLACE_ORDER_CONFIRMED" || order.customerUserId !== order.checkout.customerUserId) return invalid();
    requireOperation(intent, `marketplace-order-notification:${intent.aggregateReference}`);
    return { customerUserId: order.customerUserId, checkoutReference: order.checkout.publicReference, orderNumber: order.publicReference };
  }
  if (intent.sourceAuthority === "STORE_ORDERS") {
    const order = await db.marketplaceStoreOrder.findUnique({ where: { id: intent.aggregateReference }, include: { store: { select: { ownerUserId: true, status: true } }, marketplaceOrder: { include: { checkout: { select: { publicReference: true, customerUserId: true } } } } } });
    if (!order || order.marketplaceOrder.customerUserId !== order.marketplaceOrder.checkout.customerUserId) return invalid();
    if (intent.eventType === "STORE_ORDER_RECEIVED") {
      requireOperation(intent, `vendor-order-notification:${intent.aggregateReference}`);
      return {
        storeOwnerUserId: order.store.status === "ACTIVE" ? order.store.ownerUserId : null,
        orderNumber: order.publicReference,
        storeActionRoute: `/store/marketplace-orders/${encodeURIComponent(order.publicReference)}?storeId=${encodeURIComponent(order.storeId)}`,
      };
    }
    const source = typeof raw.sourceEventId === "string" ? await db.marketplaceStoreOrderEventIntent.findUnique({ where: { id: raw.sourceEventId } }) : null;
    if (!source || source.marketplaceStoreOrderId !== order.id || source.eventType !== intent.eventType) return invalid();
    requireOperation(intent, `store-order-notification:${raw.sourceEventId}`);
    return { customerUserId: order.marketplaceOrder.customerUserId, checkoutReference: order.marketplaceOrder.checkout.publicReference, orderNumber: order.publicReference, status: statusText(source.eventType) };
  }
  if (intent.sourceAuthority === "PAYMENT" || intent.sourceAuthority === "REFUND") {
    const refund = intent.sourceAuthority === "REFUND" ? await db.paymentRefund.findUnique({ where: { id: intent.aggregateReference } }) : null;
    const payment = refund
      ? await db.payment.findUnique({ where: { id: refund.paymentId } })
      : intent.sourceAuthority === "PAYMENT" ? await db.payment.findUnique({ where: { publicReference: intent.aggregateReference } }) : null;
    if (!payment || (refund && refund.customerUserId !== payment.userId)) return invalid();
    const checkout = payment.marketplaceCheckoutId ? await db.marketplaceCheckout.findUnique({ where: { id: payment.marketplaceCheckoutId }, select: { publicReference: true, customerUserId: true } }) : null;
    const order = payment.orderId ? await db.order.findUnique({ where: { id: payment.orderId }, select: { customerId: true } }) : null;
    if ((payment.marketplaceCheckoutId && !checkout) || (payment.orderId && !order) || (checkout && checkout.customerUserId !== payment.userId) || (order && order.customerId !== payment.userId)) return invalid();
    const recipient = { customerUserId: payment.userId, checkoutReference: checkout?.publicReference ?? null };
    if (intent.eventType === "PAYMENT_SUCCEEDED_VERIFIED" && intent.sourceAuthority === "PAYMENT") {
      if (raw.verificationSource === "PAYSTACK_VERIFY_API") {
        if (typeof raw.sourceEventId !== "string") return invalid();
        requireOperation(intent, `payment-verify-recovery-notification:${payment.id}`);
        if (!await hasVerifiedRecoveryReceiptForNotification(db, payment.id, raw.sourceEventId)) return invalid();
        return { ...recipient, paymentReference: payment.publicReference, amount: payment.amount.toFixed(2) };
      }
      const evidence = await db.paymentVerifiedEventIntent.findUnique({ where: { paymentId: payment.id } });
      if (!evidence || !["SUCCEEDED"].includes(payment.status) || payment.successfulAttemptId !== evidence.successfulAttemptId || payment.successWebhookEventId !== evidence.webhookEventId || !payment.successLedgerJournalId || !payment.amount.equals(evidence.amount) || payment.currency !== evidence.currency || intent.operationId !== `payment-verified-notification:${evidence.eventIdentity}`) return invalid();
      return { ...recipient, paymentReference: payment.publicReference, amount: payment.amount.toFixed(2) };
    }
    if (intent.eventType === "PAYMENT_STATUS_CHANGED" && intent.sourceAuthority === "PAYMENT") {
      const history = typeof raw.sourceEventId === "string" ? await db.paymentStatusHistory.findUnique({ where: { id: raw.sourceEventId } }) : null;
      if (!history || history.paymentId !== payment.id || !["FAILED", "CANCELLED", "EXPIRED"].includes(history.toStatus)) return invalid();
      requireOperation(intent, `payment-status-notification:${raw.sourceEventId}`);
      return { ...recipient, paymentReference: payment.publicReference, status: statusText(history.toStatus) };
    }
    if (refund && intent.eventType === "REFUND_STATUS_CHANGED") {
      const history = typeof raw.sourceEventId === "string" ? await db.refundStatusHistory.findUnique({ where: { id: raw.sourceEventId } }) : null;
      if (!history || history.refundId !== refund.id || (!history.operationId && !history.fromStatus) || (history.toStatus === "SUCCEEDED" && (!refund.completionLedgerJournalId || !refund.completedAt))) return invalid();
      requireOperation(intent, `refund-status-notification:${raw.sourceEventId}`);
      return { ...recipient, refundReference: refund.publicReference, amount: refund.amount.toFixed(2), status: statusText(history.toStatus) };
    }
  }
  return unsupported();
}
