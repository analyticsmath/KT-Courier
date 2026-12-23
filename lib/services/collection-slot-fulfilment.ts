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
