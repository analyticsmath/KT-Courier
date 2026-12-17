import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  marketplaceOrderLine: { findFirst: vi.fn(), findMany: vi.fn() },
  marketplaceProductReview: { create: vi.fn(), findMany: vi.fn() },
  storeAccess: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: db.storeAccess }));
import { ProductReviewSchema, submitProductReview, listMyProductReviewOpportunities, listStoreProductReviews } from "@/lib/client-platform/product-reviews.service";

const input = { type: "PRODUCT" as const, orderLineId: "c123456789012345678901234", rating: 4, body: "Item arrived as described." };
describe("Verified marketplace product reviews", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation(cb => cb(db));
    db.marketplaceOrderLine.findFirst.mockResolvedValue({ id: input.orderLineId, productReview: null });
    db.marketplaceProductReview.create.mockResolvedValue({ id: "review", rating: 4 });
    db.storeAccess.mockResolvedValue({ store: { id: "store-a" } });
  });
  it("binds eligibility to customer, delivered paid LIVE order and original handed-off item", async () => {
    await submitProductReview("customer-a", input);
    expect(db.marketplaceOrderLine.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id: input.orderLineId }, expect.objectContaining({
        marketplaceStoreOrder: { operationalScope: "LIVE", isQaAcceptance: false, derivedStatus: "DELIVERED",
          marketplaceOrder: { customerUserId: "customer-a", isQaAcceptance: false, payment: { status: "SUCCEEDED" } } },
        fulfilment: { handedOffQuantity: { gt: 0 }, proposals: { none: { status: "APPROVED" } } },
      })] },
    }));
    expect(db.marketplaceProductReview.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { orderLineId: input.orderLineId, rating: 4, body: input.body },
    }));
  });
  it("rejects ineligible and already reviewed items without a write", async () => {
    db.marketplaceOrderLine.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: input.orderLineId, productReview: { id: "existing" } });
    await expect(submitProductReview("other-customer", input)).rejects.toMatchObject({ status: 403 });
    await expect(submitProductReview("customer-a", input)).rejects.toMatchObject({ status: 409 });
    expect(db.marketplaceProductReview.create).not.toHaveBeenCalled();
  });
  it("rejects client-supplied seller/author identity and invalid ratings", () => {
    expect(ProductReviewSchema.safeParse({ ...input, storeId: "fake" }).success).toBe(false);
    expect(ProductReviewSchema.safeParse({ ...input, rating: 6 }).success).toBe(false);
  });
  it("only lists unreviewed opportunities and the vendor's own verified reviews", async () => {
    await listMyProductReviewOpportunities("customer-a");
    expect(db.marketplaceOrderLine.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [expect.any(Object), { productReview: null }] },
    }));
    await listStoreProductReviews("vendor-a");
    expect(db.storeAccess).toHaveBeenCalledWith("vendor-a", "reviews");
    expect(db.marketplaceProductReview.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { orderLine: { marketplaceStoreOrder: { storeId: "store-a", isQaAcceptance: false, operationalScope: "LIVE" } } },
    }));
  });
});
