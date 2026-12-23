import { supersedeCollectionNotice } from "@/lib/notifications/courier-pending-payment-notice";
import { canChangeCollection } from "./collection-slot-fulfilment";
import { Prisma } from "@prisma/client";
import { issueShipmentDocumentInTx } from "@/lib/shipment-documents/service";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import { formatSastAndUtc } from "@/lib/shipment-documents/contracts";
import { prisma } from "@/lib/db/prisma";
import { assertCollectionSlotAvailable } from "@/lib/client-platform/collection-schedule.server";
import { PricingError } from "@/lib/pricing/errors";
import { toInputJsonObject } from "@/lib/json/input-json";

export async function rescheduleCourierCollection(input: { orderId: string; actorUserId: string; scheduledFor: Date; expectedScheduledFor: string; reason: string }) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${input.orderId} FOR UPDATE`);
    const now = new Date();
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: {
      id: true, orderNumber: true, scheduledFor: true, status: true, isQaAcceptance: true, custodyEstablishedAt: true,
      marketplaceStoreOrderBridge: { select: { id: true } },
      pricingQuote: { select: { ruleSnapshot: true, originRegionId: true } },
      assignments: { where: { OR: [
        { status: "ACCEPTED" },
        { status: "ASSIGNED", expiresAt: { gt: now } },
        { status: "ASSIGNED", expiresAt: null },
      ] }, select: { id: true }, take: 1 },
    } });
    if (!order?.scheduledFor || !order.pricingQuote || !canChangeCollection(order)) {
      throw new PricingError("COLLECTION_RESCHEDULE_UNAVAILABLE", "Only scheduled direct bookings before custody may be rescheduled.", 409);
    }
    if (order.scheduledFor.toISOString() !== input.expectedScheduledFor) throw new PricingError("COLLECTION_SLOT_CHANGED", "Collection time changed. Reload the order.", 409);
    if (order.scheduledFor.getTime() === input.scheduledFor.getTime()) {
      throw new PricingError("COLLECTION_SLOT_UNCHANGED", "Select a different collection time.", 422);
    }
    if (order.assignments.length) throw new PricingError("COLLECTION_ASSIGNMENT_ACTIVE", "Resolve the active driver assignment before rescheduling.", 409);
    const oldRule = order.pricingQuote.ruleSnapshot;
    const rule = oldRule && typeof oldRule === "object" && !Array.isArray(oldRule) ? oldRule : {};
    if (typeof rule.serviceKey !== "string") throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "The original service cannot be identified.", 409);
    const version = await tx.deliveryServiceDefinition.findFirst({ where: { stableKey: rule.serviceKey, status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }, select: { id: true }, orderBy: { versionNumber: "desc" } });
    if (!version) throw new PricingError("COLLECTION_SCHEDULE_UNAVAILABLE", "The service has no current collection policy.", 409);
    await assertCollectionSlotAvailable(tx, { originRegionId: order.pricingQuote.originRegionId, ruleSnapshot: { ...rule, configurationId: version.id } }, input.scheduledFor, order.isQaAcceptance, now);
    // A pending payment request still applies when its pickup time changes.
    await supersedeCollectionNotice(tx, order.id);
    await tx.order.update({ where: { id: order.id }, data: { scheduledFor: input.scheduledFor } });
    const evidence = await tx.orderStatusHistory.create({ data: { orderId: order.id, status: order.status, actorUserId: input.actorUserId,
      note: "Collection rescheduled to " + input.scheduledFor.toISOString(), internalNote: input.reason } });
    // An existing printed waybill must no longer be current once the slot changes.
    // An unpaid booking has no waybill and follows the normal payment issuance path.
    const currentWaybill = await tx.shipmentDocument.findFirst({
      where: { orderId: order.id, type: "WAYBILL", status: "ISSUED" },
      select: { id: true },
    });
    const replacement = currentWaybill ? await issueShipmentDocumentInTx(tx, {
      orderId: order.id,
      type: "WAYBILL",
      actorUserId: input.actorUserId,
      actorRole: "ADMIN",
      sourceEventRef: `collection-reschedule:${evidence.id}`,
      revisionReason: "Scheduled collection time changed",
      allowSupersede: true,
    }) : null;
    await recordAdminAlertIntentInTx(tx, {
      eventType: "PARCEL_PICKUP_SCHEDULED",
      aggregateReference: `collection-reschedule:${evidence.id}`,
      title: `Parcel ${order.orderNumber} collection rescheduled`,
      summary: `New collection time is ${formatSastAndUtc(input.scheduledFor)}.${replacement ? " Use the updated waybill." : ""}`,
      adminPath: `/admin/orders/${order.id}`,
      relatedOrderId: order.id,
      metadata: { orderNumber: order.orderNumber, scheduledFor: input.scheduledFor.toISOString() },
    });
    await tx.notificationEventIntent.create({ data: { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_COLLECTION_RESCHEDULED",
      aggregateReference: order.id, operationId: `courier-collection-rescheduled:${evidence.id}`,
      safePayload: toInputJsonObject({ sourceEventId: evidence.id, scheduledFor: input.scheduledFor.toISOString() }) } });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "UPDATE", entityType: "Order", entityId: order.id,
      message: "Scheduled collection changed; payment and quotation preserved.", metadata: { previous: order.scheduledFor.toISOString(), next: input.scheduledFor.toISOString(), reason: input.reason } } });
    return { scheduledFor: input.scheduledFor.toISOString(), waybillRevision: replacement?.revision ?? null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
