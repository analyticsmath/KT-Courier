import { membershipAllows } from "@/lib/client-platform/store-permissions";
import { storeAccess } from "@/lib/client-platform/store-access";
import { PlatformError } from "@/lib/client-platform/contracts";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { prisma } from "@/lib/db/prisma";

// The destination is /store/orders, including for CUSTOMER accounts with a
// staff membership. Payment or delivery access alone does not grant orders.
export async function canTrackStoreParcel(userId: string, storeId: string) {
  try {
    const access = await storeAccess(userId, "orders", storeId);
    return access.store.id === storeId && (access.owner || membershipAllows(access.permissions, "deliveries"));
  } catch (error) {
    if (error instanceof PlatformError) return false;
    throw error;
  }
}

export async function storeParcelTrackingDestination(userId: string, orderNumber: string, storeId?: string) {
  // A waybill need not contain a store ID. Resolve it only within the actor's
  // businesses. Never silently switch stores if a specific one was supplied.
  const order = await prisma.order.findFirst({
    where: {
      orderNumber, storeId: storeId ?? { not: null },
      OR: [
        { store: { ownerUserId: userId, status: { notIn: ["SUSPENDED", "DISABLED"] } } },
        { store: { status: "ACTIVE", employeeMemberships: { some: {
          userId, status: "ACTIVE", permissions: { array_contains: ["orders", "deliveries"] },
        } } } },
      ],
    },
    select: { id: true, storeId: true },
  });
  if (!order?.storeId || (storeId && storeId !== order.storeId)) return null;
  if (!await canTrackStoreParcel(userId, order.storeId)) return null;
  return scopeStoreHref("/store/orders/" + encodeURIComponent(order.id), order.storeId);
}
