import { Prisma } from "@prisma/client";
import { eligibleCourierReviewOrder, liveDeliveryReview } from "./courier-review-policy";
import { prisma } from "@/lib/db/prisma";
import { z } from "zod";
import { PlatformError } from "./contracts";
import { recordReviewAlerts, dispatchReviewAlerts } from "./review-alerts";
import { storeAccess } from "./store-access";
export const DeliveryReviewSchema = z
  .object({
    orderId: z.string().cuid(),
    rating: z.number().int().min(1).max(5),
    body: z.string().trim().min(3).max(2000),
  })
  .strict();
export const ReviewResponseSchema = z
  .object({ response: z.string().trim().min(3).max(2000) })
  .strict();
// Preserve a single canonical completing-driver implementation.
export { DriverReviewSchema, submitDriverReview } from "./driver-reviews.service";
export async function submitDeliveryReview(
  userId: string,
  input: z.infer<typeof DeliveryReviewSchema>,
) {
  input = DeliveryReviewSchema.parse(input);
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${input.orderId} FOR UPDATE`);
    const order = await tx.order.findFirst({
      where: { id: input.orderId, ...eligibleCourierReviewOrder(userId) },
      select: { id: true, storeId: true, deliveryReview: { select: { id: true } } },
    });
    if (!order)
      throw new PlatformError(
        "REVIEW_NOT_ELIGIBLE",
        "You can review your completed deliveries.",
        403,
      );
    if (order.deliveryReview) throw new PlatformError(
      "REVIEW_ALREADY_EXISTS", "This delivery already has a review.", 409,
    );
    const review = await tx.deliveryReview.create({
      data: { ...input, authorUserId: userId, storeId: order.storeId },
      select: { id: true, rating: true, body: true, createdAt: true },
    });
    return { review, alerts: await recordReviewAlerts(tx, "delivery", review, order.id) };
  });
  await dispatchReviewAlerts(result.alerts);
  return result.review;
}
export function listMyDeliveryReviewOpportunities(customerId: string) {
  return prisma.order.findMany({
    where: { ...eligibleCourierReviewOrder(customerId), deliveryReview: null },
    select: { id: true, orderNumber: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}
export async function listDeliveryReviews(userId: string, business = false) {
  const store = business ? (await storeAccess(userId, "reviews")).store : null;
  const rows = await prisma.deliveryReview.findMany({
    where: { ...liveDeliveryReview, ...(store ? { storeId: store.id } : { authorUserId: userId }) },
    select: {
      id: true,
      rating: true,
      body: true,
      response: true,
      createdAt: true,
      respondedAt: true,
      order: { select: { orderNumber: true } },
      author: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map((r) => ({
    id: r.id,
    rating: r.rating,
    body: r.body,
    response: r.response,
    createdAt: r.createdAt.toISOString(),
    respondedAt: r.respondedAt?.toISOString() ?? null,
    orderNumber: r.order.orderNumber,
    authorName: r.author.name ?? "Customer",
  }));
}
export async function replyDeliveryReview(
  userId: string,
  id: string,
  response: string,
) {
  response = ReviewResponseSchema.parse({ response }).response;
  const store = (await storeAccess(userId, "reviews")).store;
  return prisma.$transaction(async (tx) => {
    const changed = await tx.deliveryReview.updateMany({
      where: { ...liveDeliveryReview, id, storeId: store.id },
      data: { response, respondedByUserId: userId, respondedAt: new Date() },
    });
    if (changed.count !== 1)
      throw new PlatformError("REVIEW_NOT_FOUND", "Review not found.", 404);
    await tx.adminActivityLog.create({
      data: {
        actorUserId: userId,
        action: "UPDATE",
        entityType: "DeliveryReview",
        entityId: id,
        message: "Business replied to delivery review",
        metadata: { storeId: store.id },
      },
    });
    return { saved: true };
  });
}
