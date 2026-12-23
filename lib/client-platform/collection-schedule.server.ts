import type { Prisma } from "@prisma/client";
import { PricingError } from "@/lib/pricing/errors";
import { DeliveryConfigurationSchema } from "./contracts";
import { collectionSlot } from "./collection-schedule";

/** Same transaction as quote consumption and order insertion. The advisory
 * lock serializes every competing reservation for this service/region/window.
 * Count includes pending payment bookings until their normal expiry/cancellation. */
export async function assertCollectionSlotAvailable(
  tx: Prisma.TransactionClient,
  quote: { ruleSnapshot: Prisma.JsonValue; originRegionId: string | null },
  requested: Date,
  isQaAcceptance: boolean,
  now = new Date(),
) {
  const rule = quote.ruleSnapshot as { serviceKey?: string; configurationId?: string };
  if (!rule.serviceKey || !rule.configurationId || !quote.originRegionId) {
    throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "Scheduled collection requires a service and origin region with configured collection windows.", 409);
  }
  // The same service-key lock is exclusive during configuration replacement.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${rule.serviceKey}))`;
  const row = await tx.deliveryServiceDefinition.findFirst({
    where: { id: rule.configurationId, stableKey: rule.serviceKey, status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
    select: { pricingPolicy: true },
  });
  const configuration = DeliveryConfigurationSchema.safeParse(row?.pricingPolicy);
  const policy = configuration.success && configuration.data.active ? configuration.data.collectionSchedule : null;
  if (!policy) throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "Scheduled collection is not configured for this service. Request a new quote or leave the collection time blank.", 409);
  const origin = await tx.deliveryRegion.findUnique({ where: { id: quote.originRegionId }, select: { active: true, province: true } });
  if (!origin?.active || !configuration.success || (configuration.data.regionIds.length > 0 && !configuration.data.regionIds.includes(quote.originRegionId)) || !configuration.data.provinces.some(province => province === origin.province)) {
    throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "The origin is no longer eligible for scheduled collection. Request a new quote.", 409);
  }
  const slot = collectionSlot(policy, requested, now);
  if (!slot) throw new PricingError("COLLECTION_SLOT_INVALID", "Choose a future South African collection slot within the service's operating days, hours and booking notice.", 422);
  const lock = ["collection-slot", rule.serviceKey, quote.originRegionId, slot.start.toISOString(), isQaAcceptance ? "QA" : "LIVE"].join(":");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lock}))`;
  const count = await tx.order.count({
    where: {
      isQaAcceptance,
      // Legacy marketplace preparation timestamps are not capacity reservations.
      marketplaceStoreOrderBridge: null,
      scheduledFor: { gte: slot.start, lt: slot.end },
      status: { notIn: ["CANCELLED", "FAILED"] },
      pricingQuote: { is: { originRegionId: quote.originRegionId, ruleSnapshot: { path: ["serviceKey"], equals: rule.serviceKey } } },
    },
  });
  if (count >= policy.capacityPerSlot) throw new PricingError("COLLECTION_SLOT_FULL", "This collection slot is full. Choose another time; your quote has not been consumed.", 409);
  return slot;
}
