import { formatDashboardDateTime } from "@/lib/dashboard-insights/dashboard-period";
import { COLLECTION_SLOT_MS } from "@/lib/client-platform/collection-schedule";

export function collectionFulfilmentBlock(scheduledFor: Date | null | undefined, action: "DISPATCH" | "PICKUP", now = new Date()) {
  if (!scheduledFor) return null;
  const start = scheduledFor.getTime();
  if (!Number.isFinite(start) || now.getTime() >= start + COLLECTION_SLOT_MS) {
    return "The scheduled collection window has expired. Operations must confirm a new collection slot before fulfilment.";
  }
  if (action === "PICKUP" && now.getTime() < start) return "The scheduled collection window has not started yet.";
  return null;
}

/** Marketplace seller preparation estimates are not reserved parcel collection
 * slots. The persisted bridge identifies both current and legacy marketplace
 * legs; their independent ready/handoff/custody rules remain authoritative.
 */
export function orderCollectionFulfilmentBlock(
  order: { scheduledFor?: Date | null; marketplaceStoreOrderBridge?: { id: string } | null } | null | undefined,
  action: "DISPATCH" | "PICKUP",
  now = new Date(),
) {
  if (order?.marketplaceStoreOrderBridge) return null;
  return collectionFulfilmentBlock(order?.scheduledFor, action, now);
}

type CollectionOrder = {
  status: string;
  scheduledFor: Date | null;
  marketplaceStoreOrderBridge?: { id: string } | null;
  custodyEstablishedAt?: Date | null;
};

export function canChangeCollection(order: CollectionOrder) {
  return Boolean(order.scheduledFor && !order.custodyEstablishedAt && !order.marketplaceStoreOrderBridge &&
    ["PENDING", "CONFIRMED", "PICKUP_SCHEDULED"].includes(order.status));
}

export function collectionBookingNotice(order: CollectionOrder, now = new Date()) {
  if (!canChangeCollection(order) || !order.scheduledFor) return null;
  if (orderCollectionFulfilmentBlock(order, "DISPATCH", now)) {
    return order.status === "PENDING"
      ? "The collection window expired. Payment does not reserve another slot. Contact KT Couriers to reschedule this booking."
      : "The collection window expired. Dispatch is on hold until KT Couriers confirms a new slot. No repeat payment is required.";
  }
  return `Collection starts at ${formatDashboardDateTime(order.scheduledFor)}. The pickup window lasts 30 minutes.`;
}
