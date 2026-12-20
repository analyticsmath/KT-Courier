import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { PlatformError } from "./contracts";
import { recordReviewAlerts, dispatchReviewAlerts } from "./review-alerts";
import { storeAccess } from "./store-access";

export const ProductReviewSchema = z.object({
  type: z.literal("PRODUCT"),
  orderLineId: z.string().cuid(),
  rating: z.number().int().min(1).max(5),
  body: z.string().trim().min(3).max(2000),
}).strict();

function eligibleLines(customerId: string): Prisma.MarketplaceOrderLineWhereInput {
  return {
    marketplaceStoreOrder: {
      operationalScope: "LIVE", isQaAcceptance: false, derivedStatus: "DELIVERED",
      marketplaceOrder: { customerUserId: customerId, isQaAcceptance: false, payment: { status: "SUCCEEDED" } },
    },
    // Do not attribute a substituted or entirely unavailable item to the original product.
    fulfilment: { handedOffQuantity: { gt: 0 }, proposals: { none: { status: "APPROVED" } } },
  };
}

export async function submitProductReview(customerId: string, raw: z.input<typeof ProductReviewSchema>) {
  const input = ProductReviewSchema.parse(raw);
  const result = await withLedgerRetry(() => prisma.$transaction(async tx => {
    const line = await tx.marketplaceOrderLine.findFirst({
      where: { AND: [{ id: input.orderLineId }, eligibleLines(customerId)] },
      select: { id: true, productReview: { select: { id: true } } },
    });
    if (!line) throw new PlatformError("PRODUCT_REVIEW_NOT_ELIGIBLE", "Only the customer of a delivered, paid item can review it.", 403);
    if (line.productReview) throw new PlatformError("PRODUCT_REVIEW_ALREADY_EXISTS", "This purchased item already has a review.", 409);
    const review = await tx.marketplaceProductReview.create({
      data: { orderLineId: line.id, rating: input.rating, body: input.body },
      select: { id: true, rating: true, body: true, createdAt: true },
    });
    return { review, alerts: await recordReviewAlerts(tx, "product", review, line.id) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  await dispatchReviewAlerts(result.alerts);
  return result.review;
}

export async function listMyProductReviewOpportunities(customerId: string) {
  return prisma.marketplaceOrderLine.findMany({
    where: { AND: [eligibleLines(customerId), { productReview: null }] },
    select: { id: true, title: true, marketplaceStoreOrder: { select: { publicReference: true, store: { select: { name: true } } } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}
export async function listMyProductReviews(customerId: string) {
  return prisma.marketplaceProductReview.findMany({
    where: { orderLine: { marketplaceStoreOrder: { marketplaceOrder: { customerUserId: customerId } } } },
    select: { id: true, rating: true, body: true, createdAt: true, orderLine: { select: { title: true, marketplaceStoreOrder: { select: { store: { select: { name: true } } } } } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}

export async function listStoreProductReviews(userId: string) {
  const { store } = await storeAccess(userId, "reviews");
  return prisma.marketplaceProductReview.findMany({
    where: { orderLine: { marketplaceStoreOrder: { storeId: store.id, isQaAcceptance: false, operationalScope: "LIVE" } } },
    select: { id: true, rating: true, body: true, createdAt: true, orderLine: { select: { title: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
  });
}
