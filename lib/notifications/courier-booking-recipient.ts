import type { Prisma } from "@prisma/client";
import { membershipAllows } from "@/lib/client-platform/store-permissions";

type Booking = { id: string; customerId: string | null; orderNumber: string; storeId?: string | null };

/** Direct parcel purchaser, not the marketplace seller that fulfils a buyer's
 * order. The first committed booking history supplies the actor; current
 * membership and order permissions are rechecked on every resolution. */
export async function resolveCourierBookingRecipient(db: Prisma.TransactionClient, order: Booking) {
  const direct = { customerUserId: order.customerId, orderNumber: order.orderNumber };
  if (order.customerId || !order.storeId) return direct;
  const store = await db.store.findUnique({ where: { id: order.storeId }, select: {
    id: true, ownerUserId: true, status: true, ownerUser: { select: { id: true, status: true, role: true } },
  } });
  if (!store || ["SUSPENDED", "DISABLED"].includes(store.status)) return direct;
  const booking = await db.orderStatusHistory.findFirst({ where: { orderId: order.id, status: { in: ["PENDING", "CONFIRMED"] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { actorUserId: true, status: true } });
  const bookerId = booking?.actorUserId;
  let recipientId: string | null = null;
  if (bookerId && bookerId !== store.ownerUserId) {
    const membership = await db.storeEmployeeMembership.findFirst({ where: { userId: bookerId, storeId: store.id, status: "ACTIVE" },
      select: { permissions: true, user: { select: { status: true, role: true } } } });
    if (membership?.user?.status === "ACTIVE" && ["CUSTOMER", "STORE"].includes(membership.user.role) && membershipAllows(membership.permissions, "orders")) recipientId = bookerId;
  }
  if (!recipientId && store.ownerUser?.status === "ACTIVE" && ["CUSTOMER", "STORE"].includes(store.ownerUser.role)) recipientId = store.ownerUser.id;
  return {
    ...direct, customerUserId: recipientId,
    ...(recipientId ? { storeCourierActionRoute: `/store/orders/${encodeURIComponent(order.id)}?storeId=${encodeURIComponent(store.id)}` } : {}),
  };
}
