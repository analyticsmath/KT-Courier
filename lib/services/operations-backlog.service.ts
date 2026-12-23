import { prisma } from "@/lib/db/prisma";
import { MISSING_PARCEL_DOCUMENT_WHERE } from "@/lib/shipment-documents/recovery";
import { buildOverdueDriverCashWhere } from "./driver-cash-overdue-policy";
import { resolveUnassignedOrderEscalationMinutes } from "./unassigned-order-escalation.service";

type Aggregate = { count: number; oldestAt: Date | null };
type Definition = { id: string; label: string; description: string; attentionAfterSeconds: number; query: () => Promise<Aggregate> };
export type OperationsBacklogRow = {
  id: string; label: string; description: string; count: number | null;
  oldestAgeSeconds: number | null; state: "CLEAR" | "PENDING" | "ATTENTION" | "UNAVAILABLE";
};

/** Read-only operational evidence. A failed query is never reported as an empty queue. */
export async function readOperationsBacklogs(definitions: readonly Definition[], now: Date): Promise<OperationsBacklogRow[]> {
  const rows: OperationsBacklogRow[] = [];
  // Avoid a large burst of simultaneous queries on the production pool.
  for (let i = 0; i < definitions.length; i += 3) {
    const batch = await Promise.all(definitions.slice(i, i + 3).map(async ({ id, label, description, attentionAfterSeconds, query }): Promise<OperationsBacklogRow> => {
      try {
        const value = await query();
        const oldestAgeSeconds = value.oldestAt ? Math.max(0, Math.floor((now.getTime() - value.oldestAt.getTime()) / 1000)) : null;
        if (!Number.isSafeInteger(value.count) || value.count < 0 || (value.count > 0 && (oldestAgeSeconds === null || !Number.isFinite(oldestAgeSeconds)))) throw new Error("INVALID_BACKLOG_EVIDENCE");
        return { id, label, description, count: value.count, oldestAgeSeconds,
          state: value.count === 0 ? "CLEAR" : oldestAgeSeconds! >= attentionAfterSeconds ? "ATTENTION" : "PENDING" };
      } catch {
        return { id, label, description, count: null, oldestAgeSeconds: null, state: "UNAVAILABLE" };
      }
    }));
    rows.push(...batch);
  }
  return rows;
}
export async function getOperationsBacklogSnapshot(now = new Date()) {
  const unassignedMinutes = resolveUnassignedOrderEscalationMinutes();
  const assignmentCutoff = new Date(now.getTime() - unassignedMinutes * 60_000);
  const definitions: Definition[] = [
    { id: "shipment-documents", label: "Missing waybill or POD", description: "Orders matching the canonical document recovery policy; age since last order update.", attentionAfterSeconds: 900,
      query: async () => { const result = await prisma.order.aggregate({ where: MISSING_PARCEL_DOCUMENT_WHERE, _count: { _all: true }, _min: { updatedAt: true } }); return { count: result._count._all, oldestAt: result._min.updatedAt }; } },
    { id: "dispatch-candidates", label: "Unassigned dispatch candidates", description: "Stale confirmed or scheduled orders without an active assignment. Payment eligibility is checked separately before dispatch.", attentionAfterSeconds: unassignedMinutes * 60,
      query: async () => { const result = await prisma.order.aggregate({ where: { isQaAcceptance: false,
        status: { in: ["CONFIRMED", "PICKUP_SCHEDULED"] }, currentDriverProfileId: null, updatedAt: { lte: assignmentCutoff },
        AND: [{ OR: [{ marketplaceStoreOrderBridge: { isNot: null } }, { scheduledFor: null }, { scheduledFor: { lte: now } }] }],
        assignments: { none: { status: { in: ["ASSIGNED", "ACCEPTED"] }, OR: [{ status: "ACCEPTED" }, { status: "ASSIGNED", expiresAt: { gt: now } }, { status: "ASSIGNED", expiresAt: null }] } },
        OR: [{ marketplaceStoreOrderBridge: null }, { marketplaceStoreOrderBridge: { is: { storeOrder: { acceptanceStatus: "ACCEPTED" } } } }] },
        _count: { _all: true }, _min: { updatedAt: true } }); return { count: result._count._all, oldestAt: result._min.updatedAt }; } },
    { id: "verified-payment-consumers", label: "Verified payment application", description: "Unfinished or reconciliation-required consumer receipts for verified commercial payments.", attentionAfterSeconds: 600,
      query: async () => { const result = await prisma.paymentVerifiedEventConsumerReceipt.aggregate({ where: { status: { in: ["PENDING", "PROCESSING", "RECONCILIATION_REQUIRED"] }, eventIntent: { payment: { isQaAcceptance: false } } }, _count: { _all: true }, _min: { createdAt: true } }); return { count: result._count._all, oldestAt: result._min.createdAt }; } },
    { id: "overdue-cash", label: "Overdue COD remittances", description: "Collected cash obligations past the Johannesburg settlement deadline; age since collection (or record creation).", attentionAfterSeconds: 0,
      query: async () => { const result = await prisma.cashOnDelivery.aggregate({ where: buildOverdueDriverCashWhere(now, { isQaAcceptance: false, collectorDriverId: { not: null } }), _count: { _all: true }, _min: { collectedAt: true, createdAt: true } }); return { count: result._count._all, oldestAt: result._min.collectedAt ?? result._min.createdAt }; } },
    { id: "notifications", label: "Notification delivery backlog", description: "Pending, queued, sending or retryable delivery attempts; includes future retry attempts.", attentionAfterSeconds: 900,
      query: async () => { const result = await prisma.notificationDelivery.aggregate({ where: { status: { in: ["PENDING", "QUEUED", "SENDING", "FAILED_RETRYABLE"] } }, _count: { _all: true }, _min: { createdAt: true } }); return { count: result._count._all, oldestAt: result._min.createdAt }; } },
    { id: "notification-failures", label: "Permanent notification failures", description: "Historical permanent failures; review the delivery and notification reconciliation workbench.", attentionAfterSeconds: 0,
      query: async () => { const result = await prisma.notificationDelivery.aggregate({ where: { status: "FAILED_PERMANENT" }, _count: { _all: true }, _min: { createdAt: true } }); return { count: result._count._all, oldestAt: result._min.createdAt }; } },
    { id: "storefront-projections", label: "Unresolved storefront projections", description: "Open or observed projection reconciliation cases; never assumed to be resolved by a worker heartbeat.", attentionAfterSeconds: 900,
      query: async () => { const result = await prisma.storefrontProjectionCase.aggregate({ where: { status: { in: ["OPEN", "OBSERVED"] } }, _count: { _all: true }, _min: { openedAt: true } }); return { count: result._count._all, oldestAt: result._min.openedAt }; } },
    { id: "privacy", label: "Overdue privacy requests", description: "Open requests past the recorded deadline, excluding completed, rejected or cancelled requests.", attentionAfterSeconds: 0,
      query: async () => { const result = await prisma.privacyRequest.aggregate({ where: { deadlineAt: { lte: now }, status: { notIn: ["COMPLETED", "REJECTED", "REJECTED_WITH_REASON", "CANCELLED"] } }, _count: { _all: true }, _min: { deadlineAt: true } }); return { count: result._count._all, oldestAt: result._min.deadlineAt }; } },
    { id: "reports", label: "Report processing backlog", description: "Requested, queued, running or retryable export jobs; no report contents or requester data.", attentionAfterSeconds: 900,
      query: async () => { const result = await prisma.reportJob.aggregate({ where: { status: { in: ["REQUESTED", "QUEUED", "RUNNING", "FAILED_RETRYABLE"] } }, _count: { _all: true }, _min: { createdAt: true } }); return { count: result._count._all, oldestAt: result._min.createdAt }; } },
    { id: "subscriptions", label: "Due subscription renewal jobs", description: "Due incomplete subscription jobs, including payment pending and reconciliation; activation remains separately governed.", attentionAfterSeconds: 3600,
      query: async () => { const result = await prisma.subscriptionRenewalJob.aggregate({ where: { status: { in: ["PENDING", "PROCESSING", "PAYMENT_PENDING", "RETRYABLE", "RECONCILIATION_REQUIRED"] }, nextAttemptAt: { lte: now } }, _count: { _all: true }, _min: { nextAttemptAt: true } }); return { count: result._count._all, oldestAt: result._min.nextAttemptAt }; } },
    { id: "kt50", label: "KT50 earnings awaiting review or release", description: "Held or reconciliation-required earnings past their hold date; not a promise of payable funds.", attentionAfterSeconds: 86400,
      query: async () => { const result = await prisma.promoterEarning.aggregate({ where: { status: { in: ["ACCRUED_HELD", "RECONCILIATION_REQUIRED"] }, holdUntil: { lte: now } }, _count: { _all: true }, _min: { holdUntil: true } }); return { count: result._count._all, oldestAt: result._min.holdUntil }; } },
  ];
  return { observedAt: now.toISOString(), rows: await readOperationsBacklogs(definitions, now) };
}
