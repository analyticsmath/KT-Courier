import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  order: { findFirst: vi.fn(), findMany: vi.fn() },
  review: { create: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  activity: { create: vi.fn() },
  lock: vi.fn(),
  tx: vi.fn(),
  access: vi.fn(),
  record: vi.fn(),
  emit: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  marketplaceStoreOrder: mocks.order, marketplaceStoreReview: mocks.review,
  $transaction: mocks.tx, adminActivityLog: mocks.activity, $queryRaw: mocks.lock,
} }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mocks.access }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({
  recordAdminAlertIntentInTx: mocks.record, emitAdminAlertNonBlocking: mocks.emit,
}));
import { StoreReviewSchema, submitStoreReview, listMyStoreReviewOpportunities, listMyStoreReviews, listStoreSellerReviews, replyStoreReview } from "@/lib/client-platform/store-reviews.service";
import { isSafeInternalRoute } from "@/lib/notifications/contracts";
const id = "c1234567890123456789012345";
const reviewId = "c2234567890123456789012345";
const input = { storeOrderId: id, type: "STORE" as const, rating: 2, body: "Verified seller experience" };
const tx = { marketplaceStoreOrder: mocks.order, marketplaceStoreReview: mocks.review, adminActivityLog: mocks.activity, $queryRaw: mocks.lock };

describe("independent marketplace seller reviews", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.tx.mockImplementation((work: (client: typeof tx) => Promise<unknown>) => work(tx));
    mocks.order.findFirst.mockResolvedValue({ id, publicReference: "STORE-ORDER-1", storeId: "store-a", sellerReview: null });
    mocks.review.create.mockResolvedValue({ id: reviewId, rating: 2, body: input.body, createdAt: new Date() });
    mocks.review.updateMany.mockResolvedValue({ count: 1 });
    mocks.access.mockResolvedValue({ store: { id: "store-a" } });
  });

  it("derives ownership, seller and completed paid order from the database; records alerts inside the same transaction", async () => {
    await expect(submitStoreReview("customer-a", input)).resolves.toMatchObject({ id: reviewId, rating: 2 });
    expect(mocks.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id }, expect.objectContaining({
        operationalScope: "LIVE", isQaAcceptance: false, derivedStatus: "DELIVERED", store: { isQaAcceptance: false },
        marketplaceOrder: { isQaAcceptance: false, customerUserId: "customer-a", payment: { status: "SUCCEEDED" } },
      })] },
    }));
    expect(mocks.review.create).toHaveBeenCalledWith(expect.objectContaining({ data: { marketplaceStoreOrderId: id, rating: 2, body: input.body } }));
    expect(mocks.record.mock.calls.map(([, alert]) => alert.eventType)).toEqual(["NEW_REVIEW", "LOW_RATED_REVIEW"]);
    expect(mocks.record.mock.calls.every(([client, alert]) => client === tx && isSafeInternalRoute(alert.adminPath))).toBe(true);
    expect(mocks.emit).toHaveBeenCalledTimes(2);
    expect(mocks.record.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.emit.mock.invocationCallOrder[0]!);
    expect(StoreReviewSchema.safeParse({ ...input, storeId: "unrelated" }).success).toBe(false);
  });

  it("rejects unowned, unpaid, incomplete or non-live orders without any writes", async () => {
    mocks.order.findFirst.mockResolvedValue(null);
    await expect(submitStoreReview("other-customer", input)).rejects.toMatchObject({ status: 403 });
    expect(mocks.review.create).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
  });
  it("rejects duplicate reviews and does not dispatch after a transactional alert failure", async () => {
    mocks.order.findFirst.mockResolvedValueOnce({ id, sellerReview: { id: reviewId } });
    await expect(submitStoreReview("customer-a", input)).rejects.toMatchObject({ status: 409 });
    expect(mocks.review.create).not.toHaveBeenCalled();
    mocks.record.mockRejectedValueOnce(new Error("outbox write rejected"));
    await expect(submitStoreReview("customer-a", input)).rejects.toThrow("outbox write rejected");
    expect(mocks.emit).not.toHaveBeenCalled();
  });
  it("customer and vendor reads stay with their respective canonical identities", async () => {
    await listMyStoreReviewOpportunities("customer-a");
    expect(mocks.order.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [expect.objectContaining({ marketplaceOrder: expect.objectContaining({ customerUserId: "customer-a" }) }), { sellerReview: null }] },
    }));
    await listMyStoreReviews("customer-a");
    expect(mocks.review.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { marketplaceStoreOrder: expect.objectContaining({ marketplaceOrder: { isQaAcceptance: false, customerUserId: "customer-a" } }) },
    }));
    await listStoreSellerReviews("seller-a");
    expect(mocks.access).toHaveBeenCalledWith("seller-a", "reviews");
    expect(mocks.review.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { marketplaceStoreOrder: expect.objectContaining({ storeId: "store-a", operationalScope: "LIVE" }) },
    }));
  });
  it("a seller can reply only to its own review and the reply is audited", async () => {
    await expect(replyStoreReview("seller-a", reviewId, "Thank you for your feedback")).resolves.toEqual({ saved: true });
    expect(mocks.review.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: reviewId, marketplaceStoreOrder: expect.objectContaining({ storeId: "store-a" }) },
      data: { response: "Thank you for your feedback", respondedByUserId: "seller-a", respondedAt: expect.any(Date) },
    }));
    expect(mocks.activity.create).toHaveBeenCalledTimes(1);
    mocks.review.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(replyStoreReview("seller-a", "other", "Not my store")).rejects.toMatchObject({ status: 404 });
    expect(mocks.activity.create).toHaveBeenCalledTimes(1);
  });
});
