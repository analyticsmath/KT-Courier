import { describe, expect, it, vi } from "vitest";
import {
  recordMarketplaceCancellationAdminAlertInTx,
  recordMarketplacePaymentAdminAlertInTx,
  recordMarketplaceStoreOrderAdminAlertInTx,
} from "@/lib/notifications/marketplace-admin-alerts";
import { getAdminAlertAdminPath, getAdminAlertEventLabel } from "@/lib/settings/admin-alert-recipient-policy";

const mocks = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({
  recordAdminAlertIntentInTx: mocks.record,
}));

describe("marketplace transactional admin alerts", () => {
  const db = {};
  const payment = { checkoutId: "checkout-1", paymentReference: "pay_1" };
  const storeOrder = { storeOrderReference: "mso_1", operationId: "operation-123456" };

  it("records canonical pending, paid and failure intents with a shared checkout identity", async () => {
    mocks.record.mockClear();
    await recordMarketplacePaymentAdminAlertInTx(db, { ...payment, state: "PENDING" });
    await recordMarketplacePaymentAdminAlertInTx(db, { ...payment, state: "PAID" });
    await recordMarketplacePaymentAdminAlertInTx(db, { ...payment, state: "FAILED", failureHistoryId: "history-1" });
    expect(mocks.record.mock.calls.map(([, event]) => [event.eventType, event.aggregateReference])).toEqual([
      ["MARKETPLACE_PAYMENT_PENDING", "marketplace:checkout-1"],
      ["MARKETPLACE_ORDER_PAID", "marketplace:checkout-1"],
      ["MARKETPLACE_PAYMENT_FAILED", "marketplace:checkout-1:history-1"],
    ]);
    for (const [, event] of mocks.record.mock.calls) {
      expect(getAdminAlertAdminPath(event.eventType)).toBe("/admin/marketplace-checkout");
      expect(getAdminAlertEventLabel(event.eventType)).toBeTruthy();
    }
  });

  it("deduplicates the same store event, distinguishes subsequent operations, and does not include notes", async () => {
    mocks.record.mockClear();
    await recordMarketplaceStoreOrderAdminAlertInTx(db, { ...storeOrder, eventType: "STORE_ORDER_ACCEPTED" });
    await recordMarketplaceStoreOrderAdminAlertInTx(db, { ...storeOrder, eventType: "STORE_ORDER_ACCEPTED" });
    await recordMarketplaceStoreOrderAdminAlertInTx(db, { ...storeOrder, operationId: "different-operation", eventType: "STORE_ORDER_ACCEPTED" });
    await recordMarketplaceStoreOrderAdminAlertInTx(db, { ...storeOrder, eventType: "STORE_ORDER_REJECTED" });
    const events = mocks.record.mock.calls.map(([, event]) => event);
    expect(events[0].aggregateReference).toEqual(events[1].aggregateReference);
    expect(events[0].aggregateReference).not.toEqual(events[2].aggregateReference);
    expect(events[0].aggregateReference).not.toEqual(events[3].aggregateReference);
    expect(events[0].eventType).toEqual("MARKETPLACE_STORE_ORDER_UPDATED");
    expect(events[3].eventType).toEqual("MARKETPLACE_STORE_ORDER_EXCEPTION");
    expect(events[0].metadata).toEqual({ storeOrderReference: "mso_1", storeEvent: "STORE_ORDER_ACCEPTED" });
  });

  it("records cancellation and expiry only for the real checkout, never the QA lane", async () => {
    mocks.record.mockClear();
    const checkout = { checkoutId: "checkout-1", checkoutReference: "mco_1" };
    await recordMarketplaceCancellationAdminAlertInTx(db, { ...checkout, status: "CANCELLED" });
    await recordMarketplaceCancellationAdminAlertInTx(db, { ...checkout, status: "EXPIRED", isQaAcceptance: true });
    await recordMarketplacePaymentAdminAlertInTx(db, { ...payment, state: "PAID", isQaAcceptance: true });
    await recordMarketplaceStoreOrderAdminAlertInTx(db, { ...storeOrder, eventType: "STORE_ORDER_ACCEPTED", isQaAcceptance: true });
    await recordMarketplaceStoreOrderAdminAlertInTx(db, { ...storeOrder, eventType: "PICKUP_CHALLENGE_GENERATED" });
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(mocks.record).toHaveBeenCalledWith(db, expect.objectContaining({
      eventType: "MARKETPLACE_CHECKOUT_CANCELLED",
      aggregateReference: "marketplace:checkout-1:CANCELLED",
    }));
  });
});
