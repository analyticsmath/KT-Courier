import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { assertCollectionSlotAvailable } from "@/lib/client-platform/collection-schedule.server";
import { PricingError } from "@/lib/pricing/errors";
import { toInputJsonObject } from "@/lib/json/input-json";

export async function rescheduleCourierCollection(input: { orderId: string; actorUserId: string; scheduledFor: Date; expectedScheduledFor: string; reason: string }) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${input.orderId} FOR UPDATE`);
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: {
      id: true, orderNumber: true, scheduledFor: true, status: true, isQaAcceptance: true, custodyEstablishedAt: true,
      marketplaceStoreOrderBridge: { select: { id: true } },
      pricingQuote: { select: { ruleSnapshot: true, originRegionId: true } },
      assignments: { where: { status: { in: ["ASSIGNED", "ACCEPTED"] } }, select: { id: true }, take: 1 },
    } });
    if (!order?.scheduledFor || !order.pricingQuote || order.marketplaceStoreOrderBridge || order.custodyEstablishedAt ||
        !["PENDING", "CONFIRMED", "PICKUP_SCHEDULED"].includes(order.status)) {
      throw new PricingError("COLLECTION_RESCHEDULE_UNAVAILABLE", "Only scheduled direct bookings before custody may be rescheduled.", 409);
    }
    if (order.scheduledFor.toISOString() !== input.expectedScheduledFor) throw new PricingError("COLLECTION_SLOT_CHANGED", "Collection time changed. Reload the order.", 409);
    if (order.assignments.length) throw new PricingError("COLLECTION_ASSIGNMENT_ACTIVE", "Resolve the active driver assignment before rescheduling.", 409);
    const oldRule = order.pricingQuote.ruleSnapshot;
    const rule = oldRule && typeof oldRule === "object" && !Array.isArray(oldRule) ? oldRule : {};
    if (typeof rule.serviceKey !== "string") throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "The original service cannot be identified.", 409);
    const now = new Date();
    const version = await tx.deliveryServiceDefinition.findFirst({ where: { stableKey: rule.serviceKey, status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }, select: { id: true }, orderBy: { versionNumber: "desc" } });
    if (!version) throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "The service has no current collection policy.", 409);
    await assertCollectionSlotAvailable(tx, { originRegionId: order.pricingQuote.originRegionId, ruleSnapshot: { ...rule, configurationId: version.id } }, input.scheduledFor, order.isQaAcceptance, now);
    await tx.order.update({ where: { id: order.id }, data: { scheduledFor: input.scheduledFor } });
    const evidence = await tx.orderStatusHistory.create({ data: { orderId: order.id, status: order.status, actorUserId: input.actorUserId,
      note: "Collection rescheduled to " + input.scheduledFor.toISOString(), internalNote: input.reason } });
    await tx.notificationEventIntent.create({ data: { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_COLLECTION_RESCHEDULED",
      aggregateReference: order.id, operationId: `courier-collection-rescheduled:${evidence.id}`,
      safePayload: toInputJsonObject({ sourceEventId: evidence.id, scheduledFor: input.scheduledFor.toISOString() }) } });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "UPDATE", entityType: "Order", entityId: order.id,
      message: "Scheduled collection changed; payment and quotation preserved.", metadata: { previous: order.scheduledFor.toISOString(), next: input.scheduledFor.toISOString(), reason: input.reason } } });
    return { scheduledFor: input.scheduledFor.toISOString() };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
