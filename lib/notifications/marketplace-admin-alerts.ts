import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { recordAdminAlertIntentInTx } from "./admin-alert-dispatch.service";

type AlertDatabase = Partial<Pick<Prisma.TransactionClient, "notificationEventIntent" | "notificationInboxItem" | "user">>;

type MarketplacePaymentAlert = {
  checkoutId: string;
  paymentReference: string;
  isQaAcceptance?: boolean;
  state: "PENDING" | "FAILED" | "PAID";
  failureHistoryId?: string;
};

export async function recordMarketplacePaymentAdminAlertInTx(db: AlertDatabase, input: MarketplacePaymentAlert) {
  if (input.isQaAcceptance) return;
  const eventType = input.state === "PENDING" ? "MARKETPLACE_PAYMENT_PENDING"
    : input.state === "FAILED" ? "MARKETPLACE_PAYMENT_FAILED" : "MARKETPLACE_ORDER_PAID";
  const aggregateReference = input.state === "FAILED"
    ? `marketplace:${input.checkoutId}:${input.failureHistoryId ?? input.paymentReference}`
    : `marketplace:${input.checkoutId}`;
  const label = input.state === "PAID" ? "payment confirmed" : input.state === "FAILED" ? "payment failed" : "payment pending";
  await recordAdminAlertIntentInTx(db, {
    eventType,
    aggregateReference,
    title: `Marketplace ${label} (${input.paymentReference})`,
    summary: `Marketplace checkout ${input.checkoutId}: ${label}.`,
    metadata: { checkoutId: input.checkoutId, paymentReference: input.paymentReference },
  });
}

export async function recordMarketplaceCancellationAdminAlertInTx(db: AlertDatabase, input: {
  checkoutId: string;
  checkoutReference: string;
  status: "CANCELLED" | "EXPIRED";
  isQaAcceptance?: boolean;
}) {
  if (input.isQaAcceptance) return;
  await recordAdminAlertIntentInTx(db, {
    eventType: "MARKETPLACE_CHECKOUT_CANCELLED",
    aggregateReference: `marketplace:${input.checkoutId}:${input.status}`,
    title: `Marketplace checkout ${input.status.toLowerCase()} (${input.checkoutReference})`,
    summary: "The checkout inventory reservation has been released.",
    metadata: { checkoutReference: input.checkoutReference, status: input.status },
  });
}

const STORE_ORDER_EVENTS: Readonly<Record<string, { label: string; exception?: boolean }>> = {
  STORE_ORDER_REVIEW_BEGUN: { label: "review started" },
  STORE_ORDER_ACCEPTED: { label: "accepted" },
  STORE_ORDER_REJECTED: { label: "rejected", exception: true },
  STORE_ORDER_TIMED_OUT: { label: "acceptance timed out", exception: true },
  SUBSTITUTION_PROPOSED: { label: "substitution proposed" },
  SUBSTITUTION_DECIDED: { label: "substitution decided" },
  SUBSTITUTION_EXPIRED_TO_REFUND: { label: "substitution expired", exception: true },
  STORE_ORDER_FINANCIAL_COMPOSITION_FAILED: { label: "financial adjustment blocked", exception: true },
  STORE_ORDER_ADJUSTMENT_APPLIED: { label: "adjustment applied" },
  STORE_ORDER_CANCELLATION_REQUESTED: { label: "cancellation requested", exception: true },
  PREPARATION_STARTED: { label: "preparation started" },
  PREPARATION_TIME_UPDATED: { label: "preparation time updated" },
  STORE_ORDER_READY_FOR_HANDOFF: { label: "ready for pickup" },
  COURIER_ORDER_BRIDGE_FAILED: { label: "courier handoff blocked", exception: true },
  COURIER_ORDER_BRIDGED: { label: "courier delivery created" },
  DRIVER_ASSIGNMENT_VERIFIED: { label: "driver assignment verified" },
  STORE_PICKUP_HANDOFF_VERIFIED: { label: "pickup confirmed" },
  STORE_ORDER_RECONCILIATION_REQUIRED: { label: "reconciliation required", exception: true },
};

export async function recordMarketplaceStoreOrderAdminAlertInTx(db: AlertDatabase, input: {
  storeOrderReference: string;
  eventType: string;
  operationId: string;
  isQaAcceptance?: boolean;
}) {
  if (input.isQaAcceptance || !Object.hasOwn(STORE_ORDER_EVENTS, input.eventType)) return;
  const event = STORE_ORDER_EVENTS[input.eventType]!;
  // Bind deduplication to the immutable operation and event, without exposing
  // user-supplied notes, evidence, or potentially long operation identifiers.
  const eventDigest = createHash("sha256").update(JSON.stringify([input.storeOrderReference, input.eventType, input.operationId])).digest("hex");
  await recordAdminAlertIntentInTx(db, {
    eventType: event.exception ? "MARKETPLACE_STORE_ORDER_EXCEPTION" : "MARKETPLACE_STORE_ORDER_UPDATED",
    aggregateReference: `store-order:${eventDigest}`,
    title: `Store order ${event.label} (${input.storeOrderReference})`,
    summary: `Marketplace store order ${input.storeOrderReference}: ${event.label}.`,
    metadata: { storeOrderReference: input.storeOrderReference, storeEvent: input.eventType },
  });
}
