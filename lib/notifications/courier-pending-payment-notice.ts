import { Prisma } from "@prisma/client";

type NoticeDb = Partial<Pick<Prisma.TransactionClient,
  "$executeRaw" | "notificationSourceReceipt" | "notificationMessage" | "notificationInboxItem" | "notificationDelivery">>;

/** Serialize publication and terminal booking changes for this payment request.
 * Both callers operate within their existing transaction. */
export async function lockCourierPaymentNotice(db: NoticeDb, orderId: string) {
  if (db.$executeRaw) await db.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${"courier-payment-notice:" + orderId})::bigint)`);
}

export function supersedeCourierPaymentNotice(db: NoticeDb, orderId: string) {
  return supersedeNotices(db, orderId, ["COURIER_BOOKING_PENDING_PAYMENT", "COURIER_PAYMENT_FAILED"], "PAYMENT_REQUEST_SUPERSEDED");
}

export function supersedeCollectionNotice(db: NoticeDb, orderId: string) {
  return supersedeNotices(db, orderId, ["COURIER_COLLECTION_RESCHEDULED"], "COLLECTION_SLOT_SUPERSEDED");
}

async function supersedeNotices(db: NoticeDb, orderId: string, eventTypes: string[], reason: string) {
  if (!db.notificationSourceReceipt || !db.notificationMessage || !db.notificationInboxItem || !db.notificationDelivery) return;
  await lockCourierPaymentNotice(db, orderId);
  const receipts = await db.notificationSourceReceipt.findMany({
    where: {
      sourceAuthority: "COURIER_ORDER", aggregateReference: orderId,
      sourceEventType: { in: eventTypes },
    },
    select: { id: true },
  });
  if (!receipts.length) return;
  const messages = await db.notificationMessage.findMany({
    where: { sourceReceiptId: { in: receipts.map(receipt => receipt.id) } },
    select: { id: true },
  });
  const messageIds = messages.map(message => message.id);
  if (!messageIds.length) return;
  const now = new Date();
  await db.notificationMessage.updateMany({ where: { id: { in: messageIds }, status: { in: ["CREATED", "FANOUT_COMPLETED"] } }, data: { status: "SUPERSEDED" } });
  await db.notificationInboxItem.updateMany({ where: { messageId: { in: messageIds }, state: { not: "ARCHIVED" } }, data: { state: "ARCHIVED", archivedAt: now, expiresAt: now } });
  await db.notificationDelivery.updateMany({ where: { messageId: { in: messageIds }, status: { in: ["PENDING", "QUEUED", "FAILED_RETRYABLE"] } }, data: { status: "SUPPRESSED", eligibilityReason: reason } });
}
