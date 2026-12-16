import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { dispatchAdminAlertsForEvent } from "@/lib/notifications/admin-alert-dispatch.service";
import { withPaymentDatabaseRetry } from "@/lib/payments/retry";
import { ShipmentDocumentError, type ShipmentDocumentKind } from "./contracts";
import { issueShipmentDocumentInTx } from "./service";

// Only recover never-issued documents. Explicitly voided/superseded
// documents remain governed by the existing scoped reissue workflow.
const RECOVERY_CURSOR_KEY = "operations.shipment_document_recovery_cursor.v1";

const missingWaybill: Prisma.OrderWhereInput = {
  status: { in: ["CONFIRMED", "PICKUP_SCHEDULED", "IN_PROGRESS", "PICKED_UP", "IN_TRANSIT", "DELIVERY_ATTEMPTED", "DELIVERED", "COMPLETED"] },
  shipmentDocuments: { none: { type: "WAYBILL" } },
  OR: [
    { payments: { some: { subjectType: "COURIER_ORDER", status: "SUCCEEDED", successLedgerJournalId: { not: null }, reconciliationStatus: { not: "REQUIRED" } } } },
    { marketplaceStoreOrderBridge: { is: { storeOrder: { acceptanceStatus: "ACCEPTED", marketplaceOrder: { payment: { is: { status: "SUCCEEDED", successLedgerJournalId: { not: null }, reconciliationStatus: { not: "REQUIRED" }, isQaAcceptance: false } } } } } } },
    { cashOnDelivery: { is: { policyMode: "FULL_COD", status: { in: ["READY_FOR_COLLECTION", "COLLECTED", "UNDER_RECONCILIATION", "RECONCILED"] } } } },
  ],
};
const missingPod: Prisma.OrderWhereInput = {
  status: { in: ["DELIVERED", "COMPLETED"] },
  proofOfDelivery: { isNot: null },
  shipmentDocuments: { none: { type: "POD" } },
};
export const MISSING_PARCEL_DOCUMENT_WHERE: Prisma.OrderWhereInput = {
  isQaAcceptance: false,
  OR: [missingWaybill, missingPod],
};

export async function hasMissingParcelDocuments(): Promise<boolean> {
  return Boolean(await prisma.order.findFirst({ where: MISSING_PARCEL_DOCUMENT_WHERE, select: { id: true } }));
}

async function recoverOne(orderId: string, type: ShipmentDocumentKind) {
  return withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
    const eligible = await tx.order.findFirst({
      where: { id: orderId, isQaAcceptance: false, AND: [type === "WAYBILL" ? missingWaybill : missingPod] },
      select: { id: true },
    });
    if (!eligible) return false;
    const result = await issueShipmentDocumentInTx(tx, {
      orderId,
      type,
      actorRole: "SYSTEM",
      sourceEventRef: `parcel-document-recovery:${type}:${orderId}`,
    });
    return result.created;
  }));
}

/**
 * Recovers official parcel documents after temporary issuance failures without
 * altering payment, fulfilment, proof, issuer approval, or QA state. The
 * canonical issuer revalidates financial/proof eligibility under the order lock.
 * One bounded order batch; at most two documents per order.
 */
export async function recoverMissingParcelDocumentsBatch(input: { mode: "DRY_RUN" | "APPLY"; batchSize: number }) {
  const limit = Math.min(Math.max(input.batchSize, 1), 100);
  const state = await prisma.systemSetting.findUnique({ where: { key: RECOVERY_CURSOR_KEY }, select: { value: true } });
  const cursor = typeof state?.value === "string" && state.value.length <= 191 ? state.value : null;
  const candidates = await prisma.order.findMany({
    where: {
      ...MISSING_PARCEL_DOCUMENT_WHERE,
      ...(cursor && input.mode === "APPLY" ? { id: { gt: cursor } } : {}),
    },
    select: { id: true, orderNumber: true, status: true, proofOfDelivery: { select: { id: true } }, shipmentDocuments: { select: { type: true } } },
    orderBy: { id: "asc" },
    take: limit,
  });
  let completed = 0, retried = 0, issued = 0;
  if (input.mode === "APPLY") {
    for (const order of candidates) {
      const types: ShipmentDocumentKind[] = [];
      if (!order.shipmentDocuments.some((d) => d.type === "WAYBILL")) types.push("WAYBILL");
      if (["DELIVERED", "COMPLETED"].includes(order.status) && order.proofOfDelivery && !order.shipmentDocuments.some((d) => d.type === "POD")) types.push("POD");
      let recovered = false, failed = false;
      for (const type of types) {
        try {
          if (await recoverOne(order.id, type)) { issued++; recovered = true; }
        } catch (error) {
          failed = true;
          const code = error instanceof ShipmentDocumentError ? error.code : "ISSUANCE_RETRY_REQUIRED";
          // Never log customer/address/proof details or provider error payloads.
          // The stable aggregate reference deduplicates repeat recovery alerts.
          await dispatchAdminAlertsForEvent({
            eventType: "SHIPMENT_DOCUMENT_RECOVERY_REQUIRED",
            aggregateReference: `parcel-document-recovery:${type}:${order.id}`,
            relatedOrderId: order.id,
            adminPath: code === "COMPANY_PROFILE_REQUIRED" ? "/admin/company-profile" : `/admin/orders/${order.id}`,
            title: `${type} document requires recovery (${order.orderNumber})`,
            summary: `Official ${type} issuance is incomplete (${code}). Review the order and issuer configuration. Payment and delivery evidence have not been modified.`,
            metadata: { orderId: order.id, type, code },
          }).catch(() => undefined);
        }
      }
      if (failed) retried++;
      else if (recovered) completed++;
    }
  }
  // The durable registered processor lease serializes normal runs. Advance
  // even past an unrepairable row, wrap at the end, and recheck each candidate
  // before issuing. A crash before persistence safely replays the batch.
  if (input.mode === "APPLY") {
    const value = candidates.length === limit ? candidates.at(-1)!.id : "";
    await prisma.systemSetting.upsert({
      where: { key: RECOVERY_CURSOR_KEY },
      create: { key: RECOVERY_CURSOR_KEY, label: "Shipment document recovery cursor", type: "STRING", value },
      update: { value },
    });
  }
  return {
    itemsExamined: candidates.length,
    itemsClaimed: input.mode === "APPLY" ? candidates.length : 0,
    itemsCompleted: completed,
    itemsSkipped: candidates.length - completed - retried,
    itemsRetried: retried,
    itemsReconciled: 0,
    safeSummary: `${input.mode === "DRY_RUN" ? "[DRY_RUN] " : ""}Examined ${candidates.length} parcel order(s); issued ${issued} missing document(s); ${retried} order(s) require retry or issuer review.`,
  };
}
