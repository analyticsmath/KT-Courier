import { storeAccess } from "@/lib/client-platform/store-access";
import { prisma } from "@/lib/db/prisma";

export async function getStoreByOwner(userId: string) {
  return prisma.store.findFirst({
    where: { ownerUserId: userId },
    orderBy: { createdAt: "asc" },
  });
}

export async function getStoreDashboardData(userId: string) {
  const { store } = await storeAccess(userId);
  const [user, orderCount] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      include: { storeProfile: true },
    }),
    prisma.order.count({ where: { storeId: store.id } }),
  ]);

  return { user, store, orderCount };
}
