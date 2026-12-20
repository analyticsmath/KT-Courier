import type { Prisma } from "@prisma/client";
import { recordAdminAlertIntentInTx, emitAdminAlertNonBlocking, type AdminAlertEventInput } from "@/lib/notifications/admin-alert-dispatch.service";

export type ReviewKind = "product" | "store" | "delivery" | "driver";

export function buildReviewAlerts(kind: ReviewKind, review: { id: string; rating: number }, orderReference: string): AdminAlertEventInput[] {
  const subject = kind === "store" ? "seller" : kind;
  const adminPath = kind === "store" || kind === "product"
    ? `/admin/stores?status=ALL&${kind === "store" ? "sellerReview" : "productReview"}=${encodeURIComponent(review.id)}`
    : `/admin/orders/${encodeURIComponent(orderReference)}`;
  const base = {
    aggregateReference: `${kind}-review:${review.id}`,
    adminPath,
    summary: `A customer submitted a ${subject} review after a completed order.`,
    ...(kind === "delivery" || kind === "driver" ? { relatedOrderId: orderReference } : {}),
    metadata: { rating: review.rating },
  };
  const alerts: AdminAlertEventInput[] = [{ ...base, eventType: "NEW_REVIEW", title: `New ${subject} review (${review.rating}/5)` }];
  if (review.rating <= 2) alerts.push({ ...base, eventType: "LOW_RATED_REVIEW", title: `Low-rated ${subject} review (${review.rating}/5)` });
  return alerts;
}

/** Write the event + admin inbox with the review, then deliver separately.
 * The durable worker can retry after a provider outage or process interruption.
 */
export async function recordReviewAlerts(tx: Prisma.TransactionClient, kind: ReviewKind, review: { id: string; rating: number }, orderReference: string) {
  const alerts = buildReviewAlerts(kind, review, orderReference);
  for (const alert of alerts) await recordAdminAlertIntentInTx(tx, alert);
  return alerts;
}

export async function dispatchReviewAlerts(alerts: readonly AdminAlertEventInput[]) {
  for (const alert of alerts) await emitAdminAlertNonBlocking(alert);
}
