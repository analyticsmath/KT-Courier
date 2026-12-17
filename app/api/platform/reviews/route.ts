import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import {
  DeliveryReviewSchema,
  listDeliveryReviews,
  submitDeliveryReview,
} from "@/lib/client-platform/reviews.service";
import { ProductReviewSchema, submitProductReview } from "@/lib/client-platform/product-reviews.service";
import { json, failure, mutation } from "@/lib/client-platform/api";
import { emitAdminAlertNonBlocking } from "@/lib/notifications/admin-alert-dispatch.service";
export async function GET(req: NextRequest) {
  const u = await getCurrentUser();
  if (!u) return json({ error: "Sign in to continue." }, 401);
  try {
    return json({
      reviews: await listDeliveryReviews(
        u.id,
        req.nextUrl.searchParams.get("scope") === "STORE",
      ),
    });
  } catch (e) {
    return failure(e);
  }
}
export async function POST(req: NextRequest) {
  const u = await getCurrentUser();
  if (!u) return json({ error: "Sign in to continue." }, 401);
  if (u.role !== "CUSTOMER")
    return json({ error: "A customer account is required." }, 403);
  const b = await mutation(req, `review:${u.id}`);
  if ("response" in b) return b.response;
  if (b.body && typeof b.body === "object" && "type" in b.body && b.body.type === "PRODUCT") {
    const input = ProductReviewSchema.safeParse(b.body);
    if (!input.success) return json({ error: "Choose a delivered item, 1–5 stars and a review of up to 2000 characters." }, 422);
    try {
      const created = await submitProductReview(u.id, input.data);
      await emitAdminAlertNonBlocking({
        eventType: "NEW_REVIEW",
        aggregateReference: `product-review:${created.id}`,
        title: `New verified product review (${created.rating}/5)`,
        summary: "A customer reviewed an item from a completed marketplace order.",
        adminPath: "/admin/stores",
        metadata: { rating: created.rating },
      });
      if (created.rating <= 2) await emitAdminAlertNonBlocking({
        eventType: "LOW_RATED_REVIEW",
        aggregateReference: `product-review:${created.id}`,
        title: `Low-rated product review (${created.rating}/5)`,
        summary: "A customer submitted a low-rated verified purchase review.",
        adminPath: "/admin/stores",
        metadata: { rating: created.rating },
      });
      return json(created, 201);
    } catch (e) { return failure(e); }
  }
  const p = DeliveryReviewSchema.safeParse(b.body);
  if (!p.success)
    return json(
      {
        error: "Choose 1–5 stars and write a review of up to 2000 characters.",
      },
      422,
    );
  try {
    const created = await submitDeliveryReview(u.id, p.data);
    await emitAdminAlertNonBlocking({
      eventType: "NEW_REVIEW", aggregateReference: `delivery-review:${created.id}`,
      title: `New delivery review (${created.rating}/5)`,
      summary: "A customer reviewed a completed delivery.", adminPath: "/admin/driver-reviews",
      relatedOrderId: p.data.orderId, metadata: { rating: created.rating },
    });
    if (created.rating <= 2) {
      await emitAdminAlertNonBlocking({
        eventType: "LOW_RATED_REVIEW",
        aggregateReference: `delivery-review:${created.id}`,
        title: `Low-rated delivery review (${created.rating}/5)`,
        summary: `Customer submitted a ${created.rating}-star delivery review on order ${p.data.orderId}.`,
        adminPath: `/admin/driver-reviews?rating=${created.rating}`,
        relatedOrderId: p.data.orderId,
        metadata: { rating: created.rating, orderId: p.data.orderId },
      });
    }
    return json(created, 201);
  } catch (e) {
    return failure(e);
  }
}
