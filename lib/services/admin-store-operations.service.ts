import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { liveStoreReviewOrder } from "@/lib/client-platform/store-review-policy";
import { hasPermission } from "@/lib/auth/permissions";
import { dashboardWindow, johannesburgDateRange } from "@/lib/dashboard-insights/dashboard-period";
import type { DashboardPeriod } from "@/lib/dashboard-insights/types";
import type { AuthenticatedUser } from "@/types/domain";

export type StoreReportingRange = { from: string; to: string };
export function parseStoreReportingRange(from?: string, to?: string, now = new Date()): StoreReportingRange | null {
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  const start = new Date(from + "T00:00:00.000Z");
  const end = new Date(to + "T00:00:00.000Z");
  if (!Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf()) ||
      start.toISOString().slice(0, 10) !== from || end.toISOString().slice(0, 10) !== to ||
      start > end || start.getTime() - 7200000 > now.getTime() || end.getTime() - start.getTime() > 366 * 86400000) return null;
  return { from, to };
}
type RankedItem = { productReference: string; storeId: string; title: string; units: bigint; sales: Prisma.Decimal };
type RatedItem = { productReference: string; storeId: string; title: string; reviewCount: bigint; rating: Prisma.Decimal };
export type StoreOperationsBucket = "WAITING_FOR_STORE" | "ACCEPTED" | "PACKING" | "OUT_FOR_DELIVERY" |
  "DELIVERED" | "CANCELLED" | "REFUNDED" | "REQUIRES_ACTION";

export const STORE_DRILLDOWN_BUCKETS = ["WAITING_FOR_STORE", "ACCEPTED", "PACKING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "REFUNDED", "REQUIRES_ACTION", "UNASSIGNED", "DRIVER_ACCEPTED", "PAYMENT_FAILED"] as const;
export type StoreDrilldownBucket = typeof STORE_DRILLDOWN_BUCKETS[number];

export function classifyLiveStoreOrder(order: {
  status: string; derivedStatus: string; financialResolutionStatus: string;
}): StoreOperationsBucket {
  if (order.financialResolutionStatus === "REFUND_COMPLETED") return "REFUNDED";
  if (order.status === "CANCELLED" || order.derivedStatus === "REJECTED_OR_CANCELLED") return "CANCELLED";
  if (order.derivedStatus === "DELIVERED") return "DELIVERED";
  if (["IN_TRANSIT", "DELIVERY_ATTEMPTED", "HANDOFF_IN_PROGRESS", "HANDED_OFF_TO_COURIER"].includes(order.derivedStatus)) return "OUT_FOR_DELIVERY";
  if (["PREPARING", "READY_FOR_PICKUP"].includes(order.derivedStatus)) return "PACKING";
  if (order.derivedStatus === "ACCEPTED") return "ACCEPTED";
  if (order.derivedStatus === "AWAITING_STORE_REVIEW") return "WAITING_FOR_STORE";
  return "REQUIRES_ACTION";
}

/** Read-only canonical live-store operations and paid sales; no synthetic metrics. */
export async function getStoreOperationsSnapshot(
  actor: AuthenticatedUser,
  period: DashboardPeriod,
  now = new Date(),
  range?: StoreReportingRange | null,
  selection?: { bucket?: string; page?: string; sellerReview?: string; productReview?: string },
) {
  const [storesAllowed, ordersAllowed] = await Promise.all([
    hasPermission({ userId: actor.id, role: actor.role, permissionKey: "stores.read" }),
    hasPermission({ userId: actor.id, role: actor.role, permissionKey: "orders.read" }),
  ]);
  if (!["ADMIN", "SUPER_ADMIN"].includes(actor.role) || actor.status !== "ACTIVE" || !storesAllowed || !ordersAllowed) {
    throw new Error("Store and order reporting permissions are required.");
  }
  const defaultWindow = dashboardWindow(period, now);
  const custom = range && parseStoreReportingRange(range.from, range.to, now);
  const window = custom ? {
    start: johannesburgDateRange(custom.from, custom.to).start,
    end: new Date(Math.min(now.getTime(), johannesburgDateRange(custom.from, custom.to).end.getTime() - 1)),
    label: `${custom.from} – ${custom.to} · Johannesburg`,
  } : defaultWindow;
  const createdAt = { gte: window.start, lte: window.end };
  const selectedSellerReview = typeof selection?.sellerReview === "string" && /^c[a-z0-9]{24,35}$/.test(selection.sellerReview) ? selection.sellerReview : null;
  const selectedProductReview = typeof selection?.productReview === "string" && /^c[a-z0-9]{24,35}$/.test(selection.productReview) ? selection.productReview : null;
  const live = { operationalScope: "LIVE", isQaAcceptance: false, marketplaceOrder: { isQaAcceptance: false } } as const;
  const ongoing: Prisma.MarketplaceStoreOrderWhereInput = {
    ...live, createdAt, status: { not: "CANCELLED" }, derivedStatus: { notIn: ["DELIVERED", "REJECTED_OR_CANCELLED"] },
    financialResolutionStatus: { not: "REFUND_COMPLETED" },
  };
  const unassigned: Prisma.MarketplaceStoreOrderWhereInput = {
    ...ongoing, OR: [{ deliveryBridge: null }, { deliveryBridge: { courierOrder: null } },
      { deliveryBridge: { courierOrder: { currentDriverProfileId: null } } }],
  };
  const driverAccepted: Prisma.MarketplaceStoreOrderWhereInput = {
    ...ongoing, deliveryBridge: { courierOrder: { assignments: { some: { status: "ACCEPTED" } } } },
  };
  const failedPayment: Prisma.PaymentAttemptWhereInput = {
    createdAt, status: "FAILED", payment: { marketplaceCheckout: { isQaAcceptance: false } },
  };
  const [states, failures, topStoresByPaidSales, topItemsByPaidSales, ratedItems, allStores, pendingStores, approvedStores, totalProducts, unassignedCount, driverAcceptedCount, recentReviews, recentSellerReviews] = await Promise.all([
    prisma.marketplaceStoreOrder.groupBy({
      by: ["status", "derivedStatus", "financialResolutionStatus"],
      where: { ...live, createdAt },
      _count: { _all: true },
    }),
    prisma.paymentAttempt.count({
      where: failedPayment,
    }),
    prisma.marketplaceStoreOrder.groupBy({
      by: ["storeId"],
      where: { ...live, createdAt, marketplaceOrder: { isQaAcceptance: false, payment: { status: "SUCCEEDED", isQaAcceptance: false } } },
      _count: { _all: true },
      _sum: { merchandiseSubtotal: true, modifierSubtotal: true },
      // Equal paid-order volumes should favour higher merchandise revenue,
      // not an unrelated (often much older) database identifier.
      orderBy: [{ _count: { storeId: "desc" } }, { _sum: { merchandiseSubtotal: "desc" } }, { _sum: { modifierSubtotal: "desc" } }, { storeId: "asc" }],
      take: 10,
    }),
    prisma.$queryRaw<RankedItem[]>(Prisma.sql`
      SELECT l."productReference", so."storeId", MIN(l."title") AS "title",
             SUM(l."quantity") AS "units", SUM(l."lineTotal") AS "sales"
      FROM "MarketplaceOrderLine" l
      JOIN "MarketplaceStoreOrder" so ON so.id = l."marketplaceStoreOrderId"
      JOIN "MarketplaceOrder" o ON o.id = so."marketplaceOrderId"
      JOIN "Payment" p ON p.id = o."paymentId"
      WHERE so."operationalScope" = 'LIVE' AND NOT so."isQaAcceptance" AND NOT o."isQaAcceptance"
        AND p.status = 'SUCCEEDED' AND NOT p."isQaAcceptance" AND so."createdAt" BETWEEN ${window.start} AND ${window.end}
      GROUP BY l."productReference", so."storeId"
      ORDER BY SUM(l."quantity") DESC, l."productReference", so."storeId" LIMIT 10
    `),
    prisma.$queryRaw<RatedItem[]>(Prisma.sql`
      SELECT l."productReference", so."storeId", MIN(l."title") AS "title",
             COUNT(*) AS "reviewCount", AVG(r.rating) AS "rating"
      FROM "MarketplaceProductReview" r
      JOIN "MarketplaceOrderLine" l ON l.id = r."orderLineId"
      JOIN "MarketplaceStoreOrder" so ON so.id = l."marketplaceStoreOrderId"
      JOIN "MarketplaceOrder" o ON o.id = so."marketplaceOrderId"
      WHERE so."operationalScope" = 'LIVE' AND NOT so."isQaAcceptance" AND NOT o."isQaAcceptance"
        AND r."createdAt" BETWEEN ${window.start} AND ${window.end}
      GROUP BY l."productReference", so."storeId"
      ORDER BY AVG(r.rating) DESC, COUNT(*) DESC, l."productReference", so."storeId" LIMIT 10
    `),
    prisma.store.count({ where: { isQaAcceptance: false } }),
    prisma.store.count({ where: { status: "PENDING", isQaAcceptance: false } }),
    prisma.store.count({ where: { status: "ACTIVE", isQaAcceptance: false } }),
    prisma.catalogProduct.count({ where: { offers: { some: { store: { isQaAcceptance: false } } } } }),
    prisma.marketplaceStoreOrder.count({ where: unassigned }),
    prisma.marketplaceStoreOrder.count({ where: driverAccepted }),
    prisma.marketplaceProductReview.findMany({
      where: { ...(selectedProductReview ? { id: selectedProductReview } : { createdAt }), orderLine: { marketplaceStoreOrder: live } },
      select: { id: true, rating: true, body: true, createdAt: true, orderLine: { select: { title: true, marketplaceStoreOrder: { select: { publicReference: true, store: { select: { name: true } } } } } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50,
    }),
    prisma.marketplaceStoreReview.findMany({
      where: { ...(selectedSellerReview ? { id: selectedSellerReview } : { createdAt }), marketplaceStoreOrder: liveStoreReviewOrder },
      select: { id: true, rating: true, body: true, response: true, createdAt: true,
        marketplaceStoreOrder: { select: { publicReference: true, store: { select: { name: true } } } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50,
    }),
  ]);
  const counts: Record<StoreOperationsBucket, number> = {
    WAITING_FOR_STORE: 0, ACCEPTED: 0, PACKING: 0, OUT_FOR_DELIVERY: 0,
    DELIVERED: 0, CANCELLED: 0, REFUNDED: 0, REQUIRES_ACTION: 0,
  };
  for (const row of states) counts[classifyLiveStoreOrder(row)] += row._count._all;
  const names = await prisma.store.findMany({
    where: { id: { in: [...new Set([...topStoresByPaidSales, ...topItemsByPaidSales, ...ratedItems].map(row => row.storeId))] } },
    select: { id: true, name: true, slug: true },
  });
  const nameById = new Map(names.map(row => [row.id, row]));
  const bucket = STORE_DRILLDOWN_BUCKETS.find(value => value === selection?.bucket);
  const requested = Number(selection?.page);
  const page = Number.isSafeInteger(requested) && requested > 0 && requested <= 10000 ? requested : 1;
  const drilldown = bucket ? await (async () => {
    if (bucket === "PAYMENT_FAILED") {
      const attempts = await prisma.paymentAttempt.findMany({
        where: failedPayment, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * 50, take: 50,
        select: { id: true, publicReference: true, merchantReference: true, status: true, amount: true, createdAt: true, payment: { select: { publicReference: true } } },
      });
      return { bucket, page, total: failures, rows: attempts.map(attempt => ({
        id: attempt.id, reference: attempt.publicReference ?? attempt.merchantReference,
        name: attempt.payment.publicReference, status: attempt.status, amount: attempt.amount.toFixed(2), createdAt: attempt.createdAt,
      })) };
    }
    const where: Prisma.MarketplaceStoreOrderWhereInput = bucket === "UNASSIGNED" ? unassigned : bucket === "DRIVER_ACCEPTED" ? driverAccepted : {
      ...live, createdAt,
      OR: states.filter(row => classifyLiveStoreOrder(row) === bucket).map(row => ({
        status: row.status, derivedStatus: row.derivedStatus, financialResolutionStatus: row.financialResolutionStatus,
      })),
    };
    const rows = await prisma.marketplaceStoreOrder.findMany({
      where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * 50, take: 50,
      select: { id: true, publicReference: true, derivedStatus: true, groupTotal: true, createdAt: true, store: { select: { name: true } } },
    });
    return { bucket, page, total: bucket === "UNASSIGNED" ? unassignedCount : bucket === "DRIVER_ACCEPTED" ? driverAcceptedCount : counts[bucket],
      rows: rows.map(row => ({ id: row.id, reference: row.publicReference, name: row.store.name, status: row.derivedStatus, amount: row.groupTotal.toFixed(2), createdAt: row.createdAt })) };
  })() : null;
  return {
    period, windowLabel: window.label, customRange: custom || null, totalProducts,
    counts, unassignedCount, driverAcceptedCount, drilldown, recentReviews, recentSellerReviews, selectedSellerReview, selectedProductReview, totalStoreOrders: states.reduce((sum, row) => sum + row._count._all, 0),
    failedMarketplacePaymentAttempts: failures,
    accountCounts: { total: allStores, pending: pendingStores, active: approvedStores },
    paidTopStores: topStoresByPaidSales.map(row => ({
      id: row.storeId, name: nameById.get(row.storeId)?.name ?? "Store record unavailable",
      slug: nameById.get(row.storeId)?.slug ?? null,
      paidStoreOrders: row._count._all,
      merchandise: new Prisma.Decimal(row._sum.merchandiseSubtotal ?? 0)
        .add(new Prisma.Decimal(row._sum.modifierSubtotal ?? 0)).toFixed(2),
    })),
    paidTopItems: topItemsByPaidSales.map(row => ({
      reference: row.productReference, title: row.title, storeId: row.storeId,
      storeName: nameById.get(row.storeId)?.name ?? "Store record unavailable",
      units: Number(row.units), sales: row.sales.toFixed(2),
    })),
    topRatedItems: ratedItems.map(row => ({ reference: row.productReference, title: row.title, storeId: row.storeId,
      storeName: nameById.get(row.storeId)?.name ?? "Store record unavailable",
      rating: row.rating.toFixed(2), reviewCount: Number(row.reviewCount),
    })),
    caveats: [
      "Only LIVE operational-scope store orders are counted; legacy imports and simulations are excluded.",
      "Sales rankings use linked SUCCEEDED marketplace payments, not arbitrary cart totals.",
      "Failed marketplace payments count failed provider attempts, not unique customers or completed orders. Driver assignment counts are additional, non-exclusive operational indicators.",
      "Product ratings are verified reviews of delivered original items, grouped by product and seller; review dates determine the rating period.",
    ],
  };
}
