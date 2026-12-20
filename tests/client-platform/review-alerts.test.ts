import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({
  recordAdminAlertIntentInTx: vi.fn(), emitAdminAlertNonBlocking: vi.fn(),
}));
import { buildReviewAlerts, type ReviewKind } from "@/lib/client-platform/review-alerts";
import { isSafeInternalRoute } from "@/lib/notifications/contracts";

describe("review alerts resolve to the correct actual admin record", () => {
  it.each([
    ["store", "/admin/stores?status=ALL&sellerReview=review-a"],
    ["product", "/admin/stores?status=ALL&productReview=review-a"],
    ["delivery", "/admin/orders/order-a"],
    ["driver", "/admin/orders/order-a"],
  ] as [ReviewKind, string][])("%s feedback links correctly and low ratings generate two events", (kind, path) => {
    const alerts = buildReviewAlerts(kind, { id: "review-a", rating: 2 }, "order-a");
    expect(alerts.map(alert => alert.eventType)).toEqual(["NEW_REVIEW", "LOW_RATED_REVIEW"]);
    expect(alerts.every(alert => alert.adminPath === path && isSafeInternalRoute(alert.adminPath))).toBe(true);
    expect(alerts.every(alert => alert.aggregateReference === `${kind}-review:review-a`)).toBe(true);
    expect(alerts.every(alert => alert.relatedOrderId === (kind === "delivery" || kind === "driver" ? "order-a" : undefined))).toBe(true);
    expect(buildReviewAlerts(kind, { id: "review-a", rating: 3 }, "order-a")).toHaveLength(1);
  });
});
