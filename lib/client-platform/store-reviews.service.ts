import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { recordReviewAlerts, dispatchReviewAlerts } from "./review-alerts";
import { PlatformError } from "./contracts";
import { storeAccess } from "./store-access";
import { ReviewResponseSchema } from "./reviews.service";

export const StoreReviewSchema = z.object({
  type: z.literal("STORE"),
  storeOrderId: z.string().cuid(),
  rating: z.number().int().min(1).max(5),
  body: z.string().trim().min(3).max(2000),
}).strict();

import { liveStoreReviewOrder, eligibleStoreReviewOrder } from "./store-review-policy";

export async function submitStoreReview(customerId: string, raw: z.input<typeof StoreReviewSchema>) {
  const input = StoreReviewSchema.parse(raw);
  const result = await withLedgerRetry(() => prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceStoreOrder" WHERE "id" = ${input.storeOrderId} FOR UPDATE`);
    const order = await tx.marketplaceStoreOrder.findFirst({
      where: { AND: [{ id: input.storeOrderId }, eligibleStoreReviewOrder(customerId)] },
      select: { id: true, publicReference: true, storeId: true, sellerReview: { select: { id: true } } },
    });
    if (!order) throw new PlatformError("STORE_REVIEW_NOT_ELIGIBLE", "Only the customer of a paid, delivered store order can review its seller.", 403);
    if (order.sellerReview) throw new PlatformError("STORE_REVIEW_ALREADY_EXISTS", "This store order already has a seller review.", 409);
    const review = await tx.marketplaceStoreReview.create({
      data: { marketplaceStoreOrderId: order.id, rating: input.rating, body: input.body },
      select: { id: true, rating: true, body: true, createdAt: true },
    });
    const alerts = await recordReviewAlerts(tx, "store", review, order.publicReference);
    return { review, alerts };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })).catch(error => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" &&
        Array.isArray(error.meta?.target) && error.meta.target.includes("marketplaceStoreOrderId")) {
      throw new PlatformError("STORE_REVIEW_ALREADY_EXISTS", "This store order already has a seller review.", 409);
    }
    throw error;
  });
  await dispatchReviewAlerts(result.alerts);
  return result.review;
}

export function listMyStoreReviewOpportunities(customerId: string) {
  return prisma.marketplaceStoreOrder.findMany({
    where: { AND: [eligibleStoreReviewOrder(customerId), { sellerReview: null }] },
    select: { id: true, publicReference: true, store: { select: { name: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}

const sellerReviewSelect = {
  id: true, rating: true, body: true, createdAt: true, response: true, respondedAt: true,
  marketplaceStoreOrder: { select: { publicReference: true, store: { select: { name: true } }, marketplaceOrder: { select: { customer: { select: { name: true } } } } } },
} as const;

export function listMyStoreReviews(customerId: string) {
  return prisma.marketplaceStoreReview.findMany({
    where: { marketplaceStoreOrder: { ...liveStoreReviewOrder,
      marketplaceOrder: { isQaAcceptance: false, customerUserId: customerId } } },
    select: sellerReviewSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}

export async function listStoreSellerReviews(userId: string) {
  const { store } = await storeAccess(userId, "reviews");
  return prisma.marketplaceStoreReview.findMany({
    where: { marketplaceStoreOrder: { ...liveStoreReviewOrder, storeId: store.id } },
    select: sellerReviewSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}

export async function replyStoreReview(userId: string, reviewId: string, rawResponse: string) {
  const response = ReviewResponseSchema.parse({ response: rawResponse }).response;
  const { store } = await storeAccess(userId, "reviews");
  return prisma.$transaction(async tx => {
    const changed = await tx.marketplaceStoreReview.updateMany({
      where: { id: reviewId, marketplaceStoreOrder: { ...liveStoreReviewOrder, storeId: store.id } },
      data: { response, respondedByUserId: userId, respondedAt: new Date() },
    });
    if (changed.count !== 1) throw new PlatformError("REVIEW_NOT_FOUND", "Review not found.", 404);
    await tx.adminActivityLog.create({
      data: { actorUserId: userId, action: "UPDATE", entityType: "MarketplaceStoreReview", entityId: reviewId,
        message: "Business replied to verified seller review", metadata: { storeId: store.id } },
    });
    return { saved: true };
  });
}
