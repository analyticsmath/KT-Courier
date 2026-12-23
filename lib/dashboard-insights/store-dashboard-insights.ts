import "server-only";
import { requireAuth } from "@/lib/auth/guards";
import { storeAccess } from "@/lib/client-platform/store-access";
import { prisma } from "@/lib/db/prisma";
import { dashboardWindow } from "./dashboard-period";
import { countInsight } from "./count-insight";
import type { DashboardPeriod } from "./types";

export async function getStoreDashboardInsights(period: DashboardPeriod) {
  const user = await requireAuth();
  const { store } = await storeAccess(user.id, "orders");
  return countInsight(dashboardWindow(period), "Marketplace order volume", "Marketplace orders by creation date. Courier delivery requests are excluded.", {
    count: (gte, lt) => prisma.marketplaceStoreOrder.count({ where: { storeId: store.id, createdAt: { gte, lt } } }),
    dates: async (gte, lt, take) => (await prisma.marketplaceStoreOrder.findMany({ where: { storeId: store.id, createdAt: { gte, lt } }, select: { createdAt: true }, orderBy: { createdAt: "asc" }, take })).map((row) => row.createdAt),
  });
}

/** Same store ownership boundary as the courier order list. */
export async function getStoreCourierInsights(period: DashboardPeriod) {
  const user = await requireAuth();
  const { store } = await storeAccess(user.id, "orders");
  return countInsight(dashboardWindow(period), "Courier delivery activity", "Your store's courier requests by creation date.", {
    count: (gte, lt) => prisma.order.count({ where: { storeId: store.id, createdAt: { gte, lt } } }),
    dates: async (gte, lt, take) => (await prisma.order.findMany({ where: { storeId: store.id, createdAt: { gte, lt } }, select: { createdAt: true }, orderBy: { createdAt: "asc" }, take })).map(row => row.createdAt),
  });
}

/** Aggregate the complete selected cohort; never infer totals from the recent list. */
export async function getStoreCourierBreakdown(period: DashboardPeriod) {
  const user=await requireAuth();
  const {store}=await storeAccess(user.id,"orders");
  const window=dashboardWindow(period);
  return prisma.order.groupBy({by:["status"],where:{storeId:store.id,createdAt:{gte:window.start,lt:window.end}},_count:{_all:true}});
}
