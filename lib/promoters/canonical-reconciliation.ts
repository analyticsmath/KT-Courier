import type { Prisma, PromoterReconciliationCase } from "@prisma/client";
import { createPromoterQualificationAuthorities } from "./qualification-authorities";

type Db = Prisma.TransactionClient;

/** A null result means the source is incomplete or the reason needs a
 * specialist reconciliation. Only a positively established false can close it. */
export async function canonicalPromoterFinding(db: Db, row: PromoterReconciliationCase): Promise<boolean | null> {
  const q = row.qualificationId ? await db.promoterQualification.findUnique({
    where: { id: row.qualificationId }, include: { attribution: { include: { touch: true, programVersion: { include: { program: true } } } } },
  }) : null;
  const a = row.attributionId ? await db.promoterAttribution.findUnique({
    where: { id: row.attributionId }, include: { touch: true, programVersion: { include: { program: true } } },
  }) : q?.attribution;
  switch (row.reason) {
    case "ATTRIBUTION_WITHOUT_VALID_TOUCH":
      return a ? a.touch.validityStatus !== "VALID" || a.touch.occurredAt > a.attributedAt || a.touch.programVersionId !== a.programVersionId || a.touch.promoterAccountId !== a.promoterAccountId || a.touch.enrollmentId !== a.enrollmentId : null;
    case "DUPLICATE_ATTRIBUTION":
      return a ? (await db.promoterAttribution.count({ where: { subjectType: a.subjectType, subjectKey: a.subjectKey, status: { not: "INVALIDATED" } } })) > 1 : null;
    case "QUALIFICATION_WITHOUT_ATTRIBUTION":
      return q ? !a || q.attributionId !== a.id || a.status === "INVALIDATED" || q.programVersionId !== a.programVersionId : null;
    case "DUPLICATE_QUALIFICATION":
      return q ? (await db.promoterQualification.count({ where: { attributionId: q.attributionId, status: { notIn: ["INVALIDATED", "REVERSED"] } } })) > 1 : null;
    case "ATTRIBUTION_SUBJECT_MISMATCH":
    case "ATTRIBUTION_AFTER_SUBJECT_CREATION":
    case "SELF_REFERRAL_SUSPECTED": {
      if (!a) return null;
      const subject = a.subjectType === "CUSTOMER" && a.customerUserId ? await db.user.findUnique({ where: { id: a.customerUserId }, select: { id: true, createdAt: true } })
        : a.subjectType === "STORE" && a.storeId ? await db.store.findUnique({ where: { id: a.storeId }, select: { id: true, createdAt: true, ownerUserId: true } })
        : a.subjectType === "BUSINESS_CUSTOMER" && a.businessAccountId ? await db.customerProfile.findFirst({ where: { id: a.businessAccountId, businessName: { not: null } }, select: { id: true, createdAt: true, userId: true } })
        : a.subjectType === "DRIVER" && a.driverProfileId ? await db.driverProfile.findUnique({ where: { id: a.driverProfileId }, select: { id: true, createdAt: true, userId: true } }) : null;
      if (!subject) return null;
      if (row.reason === "ATTRIBUTION_SUBJECT_MISMATCH") return a.subjectKey !== `${a.subjectType}:${subject.id}` || a.programVersion.program.targetType !== a.subjectType || [a.customerUserId, a.storeId, a.driverProfileId, a.businessAccountId].filter(Boolean).length !== 1;
      if (row.reason === "ATTRIBUTION_AFTER_SUBJECT_CREATION") return a.attributedAt > subject.createdAt || a.touch.occurredAt > subject.createdAt;
      // A distinct owner does not establish absence of duplicated identity or
      // shared payout accounts; leave fraud review to the actual risk process.
      return null;
    }
    case "QUALIFYING_EVENT_MISMATCH":
    case "QUALIFICATION_AFTER_REFUND":
      if (!q || !a) return null;
      return !(await canonicalPromoterQualification(db, q, a));
    default:
      return null;
  }
}

export async function canonicalPromoterQualification(
  db: Db,
  q: Pick<Prisma.PromoterQualificationGetPayload<object>, "programVersionId" | "qualifyingEventType" | "courierOrderId" | "marketplaceOrderId" | "marketplaceStoreOrderId" | "paymentId" | "qualifyingAmount" | "storeSettlementId">,
  a: Prisma.PromoterAttributionGetPayload<{ include: { programVersion: true } }>,
): Promise<boolean> {
  if (a.status === "INVALIDATED" || q.programVersionId !== a.programVersionId || q.qualifyingEventType !== a.programVersion.qualifyingEventType) return false;
  const authority = createPromoterQualificationAuthorities(db);
  const canonical = q.qualifyingEventType === "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER" && q.courierOrderId && a.customerUserId ? await authority.courierOrder(q.courierOrderId, a.customerUserId)
    : q.qualifyingEventType === "CUSTOMER_FIRST_COMPLETED_SETTLED_MARKETPLACE_ORDER" && q.marketplaceOrderId && a.customerUserId ? await authority.marketplaceOrder(q.marketplaceOrderId, a.customerUserId)
    : q.qualifyingEventType === "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER" && a.businessAccountId && !q.marketplaceStoreOrderId && Boolean(q.courierOrderId) !== Boolean(q.marketplaceOrderId) ? await authority.businessOrder((q.courierOrderId ?? q.marketplaceOrderId)!, a.businessAccountId, q.courierOrderId ? "COURIER" : "MARKETPLACE")
    : q.qualifyingEventType === "STORE_FIRST_SETTLED_MARKETPLACE_ORDER" && q.marketplaceStoreOrderId && a.storeId ? await authority.storeSettlement(q.marketplaceStoreOrderId, a.storeId)
    : q.qualifyingEventType === "DRIVER_FIRST_COMPLETED_SETTLED_DELIVERY" && q.courierOrderId && a.driverProfileId ? await authority.driverDelivery(q.courierOrderId, a.driverProfileId) : null;
  if (!canonical?.ledgerJournalId || !canonical.completedAt || canonical.completedAt < a.attributedAt || canonical.completedAt > a.expiresAt || canonical.completedAt > new Date() || canonical.paymentId !== q.paymentId || !q.qualifyingAmount?.equals(canonical.amount) || (q.storeSettlementId && (!("settlementId" in canonical) || q.storeSettlementId !== canonical.settlementId))) return false;
  return authority.isFirstQualifiedEvent({ eventType: q.qualifyingEventType, subjectId: (a.customerUserId ?? a.businessAccountId ?? a.storeId ?? a.driverProfileId)!, id: canonical.id, completedAt: canonical.completedAt });
}
