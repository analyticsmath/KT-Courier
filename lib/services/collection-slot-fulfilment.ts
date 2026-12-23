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
