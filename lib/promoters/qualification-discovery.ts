import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { createPromoterQualificationAuthorities } from "./qualification-authorities";
import { observePromoterQualificationEvidence } from "./qualification-earning.service";
import { PromoterError } from "./errors";

const CURSOR_KEY = "operations.promoter_qualification_discovery_cursor";
type Candidate = { id: string; paymentId: string; completedAt: Date | null; ledgerJournalId: string | null };
/** Observe real completed events for newly registered referral subjects. A durable
 * cursor prevents inactive/legacy subjects monopolising the operations worker.
 * The canonical observer independently revalidates first-event and ledger evidence. */
export async function discoverPromoterQualifications(batchSize: number) {
  const limit = Math.min(Math.max(batchSize, 1), 100);
  const cursorRow = await prisma.systemSetting.findUnique({ where: { key: CURSOR_KEY }, select: { value: true } });
  const cursor = typeof cursorRow?.value === "string" ? cursorRow.value : "";
  const attributions = await prisma.promoterAttribution.findMany({
    where: { status: { in: ["ATTRIBUTED", "PENDING_QUALIFICATION", "EXPIRED"] }, qualifications: { none: {} }, ...(cursor ? { id: { gt: cursor } } : {}) },
    include: { programVersion: true }, orderBy: { id: "asc" }, take: limit,
  });
  const authority = createPromoterQualificationAuthorities();
  let observed = 0;
  let failed = 0;
  for (const a of attributions) {
    try {
      const event = a.programVersion.qualifyingEventType;
      let ids: string[] = [];
      let lookup: ((id: string) => Promise<Candidate | null>) | null = null;
      let field: "courierOrderId" | "marketplaceOrderId" | "marketplaceStoreOrderId" = "courierOrderId";
      if (event === "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER" && a.customerUserId) {
        const subject = a.customerUserId;
        ids = (await prisma.order.findMany({ where: { customerId: subject, isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] }, createdAt: { lte: a.expiresAt } }, select: { id: true } })).map(x => x.id);
        lookup = id => authority.courierOrder(id, subject);
      } else if (event === "CUSTOMER_FIRST_COMPLETED_SETTLED_MARKETPLACE_ORDER" && a.customerUserId) {
        const subject = a.customerUserId;
        ids = (await prisma.marketplaceOrder.findMany({ where: { customerUserId: subject, isQaAcceptance: false, status: "CONFIRMED", createdAt: { lte: a.expiresAt } }, select: { id: true } })).map(x => x.id);
        lookup = id => authority.marketplaceOrder(id, subject); field = "marketplaceOrderId";
      } else if (event === "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER" && a.businessAccountId) {
        const subject = a.businessAccountId;
        const profile = await prisma.customerProfile.findFirst({ where: { id: subject, businessName: { not: null } }, select: { userId: true } });
        if (!profile) continue;
        const [courier, marketplace] = await Promise.all([
          prisma.order.findMany({ where: { customerId: profile.userId, isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] }, createdAt: { lte: a.expiresAt } }, select: { id: true } }),
          prisma.marketplaceOrder.findMany({ where: { customerUserId: profile.userId, isQaAcceptance: false, status: "CONFIRMED", createdAt: { lte: a.expiresAt } }, select: { id: true } }),
        ]);
        ids = [...courier.map(x => "c:" + x.id), ...marketplace.map(x => "m:" + x.id)];
        lookup = id => authority.businessOrder(id.slice(2), subject, id.startsWith("c:") ? "COURIER" : "MARKETPLACE");
      } else if (event === "STORE_FIRST_SETTLED_MARKETPLACE_ORDER" && a.storeId) {
        const subject = a.storeId;
        ids = (await prisma.marketplaceSettlementSnapshot.findMany({ where: { marketplaceStoreOrder: { storeId: subject }, status: "COMPLETED", settledAt: { lte: a.expiresAt } }, distinct: ["marketplaceStoreOrderId"], select: { marketplaceStoreOrderId: true } })).map(x => x.marketplaceStoreOrderId);
        lookup = id => authority.storeSettlement(id, subject); field = "marketplaceStoreOrderId";
      } else if (event === "DRIVER_FIRST_COMPLETED_SETTLED_DELIVERY" && a.driverProfileId) {
        const subject = a.driverProfileId;
        ids = (await prisma.driverEarning.findMany({ where: { driverId: subject, isQaAcceptance: false, serviceCompletedAt: { lte: a.expiresAt } }, distinct: ["orderId"], select: { orderId: true } })).map(x => x.orderId);
        lookup = id => authority.driverDelivery(id, subject);
      }
      if (!lookup) continue;
      let first: Candidate | null = null;
      for (const id of ids) {
        const item = await lookup(id);
        if (!item?.ledgerJournalId || !item.completedAt || item.completedAt < a.attributedAt || item.completedAt > a.expiresAt) continue;
        if (!first || item.completedAt < first.completedAt! || (item.completedAt.getTime() === first.completedAt!.getTime() && item.id < first.id)) {
          first = item;
          if (event === "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER") field = id.startsWith("c:") ? "courierOrderId" : "marketplaceOrderId";
        }
      }
      if (!first) continue;
      await observePromoterQualificationEvidence(prisma, { operationId: `promoter-observe:${createHash("sha256").update(a.id).digest("hex")}`,
        attributionId: a.id, subjectType: a.subjectType, qualifyingEventType: event, [field]: first.id, paymentId: first.paymentId,
        paymentSucceeded: true, paymentSettled: true, fulfilmentCompleted: true });
      observed++;
    } catch (error) {
      // Lost eligibility is not a worker failure; transient database/ledger errors
      // are counted and retried on the next cursor pass.
      if (!(error instanceof PromoterError && error.code === "PROMOTER_NOT_ELIGIBLE")) failed++;
    }
  }
  const next = attributions.length === limit ? attributions.at(-1)!.id : "";
  await prisma.systemSetting.upsert({ where: { key: CURSOR_KEY }, create: { key: CURSOR_KEY, type: "STRING", label: "Promoter qualification discovery cursor", value: next }, update: { value: next } });
  return { examined: attributions.length, observed, failed };
}
