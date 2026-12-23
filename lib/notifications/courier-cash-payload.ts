import type { Prisma } from "@prisma/client";
import { resolveCourierBookingRecipient } from "./courier-booking-recipient";
import { NotificationPolicyError } from "./contracts";
import { verifiedCodCollectionReceipt } from "@/lib/payments/verified-cod-collection-receipt";

type CashIntent = Readonly<{
  eventType: string;
  aggregateReference: string;
  operationId: string;
  safePayload: unknown;
}>;

const invalid = (): never => {
  throw new NotificationPolicyError("CLIENT_NOTIFICATION_SOURCE_EVIDENCE_INVALID");
};

/** Reconstruct the customer and cash result from the committed event. Never
 * accept a recipient or an amount supplied in the notification payload. */
export async function resolveCourierCashPayload(
  db: Prisma.TransactionClient,
  intent: CashIntent,
): Promise<Record<string, unknown>> {
  const raw = intent.safePayload && typeof intent.safePayload === "object" && !Array.isArray(intent.safePayload)
    ? intent.safePayload as Record<string, unknown> : {};
  const source = raw.sourceEventOperationId;
  if (typeof source !== "string" || !source || intent.operationId !== `courier-cash:${source}`) return invalid();
  const collected = intent.eventType === "COURIER_CASH_COLLECTED";
  if (!collected && intent.eventType !== "COURIER_CASH_COLLECTION_FAILED") return invalid();
  const event = await db.cashOnDeliveryEvent.findUnique({
    where: { operationId: source },
    include: {
      cashOnDelivery: {
        include: { order: { select: { id: true, customerId: true, storeId: true, orderNumber: true, isQaAcceptance: true } } },
      },
    },
  });
  if (!event || !event.actorUserId || event.eventType !== (collected ? "COLLECTED" : "COLLECTION_FAILED")
    || event.cashOnDelivery.orderId !== intent.aggregateReference
    || event.cashOnDelivery.order.id !== intent.aggregateReference) return invalid();
  const cod = event.cashOnDelivery;
  const recipient = await resolveCourierBookingRecipient(db, cod.order);
  if (!collected) {
    if (!event.safeReasonCode) return invalid();
    return recipient;
  }
  if (!cod.collectionOperationId || source !== `collection:${cod.collectionOperationId}`) return invalid();
  const receipt = await verifiedCodCollectionReceipt(db, cod, Boolean(cod.isQaAcceptance || cod.order.isQaAcceptance));
  if (!receipt) return invalid();
  return { ...recipient, amount: receipt.amount.toFixed(2) };
}
