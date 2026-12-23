import { describe, expect, it, vi } from "vitest";
import { resolveRequiredDomainPayload } from "@/lib/notifications/required-domain-payload";
import { supersedeCourierPaymentNotice } from "@/lib/notifications/courier-pending-payment-notice";
import { currentRequiredSourceRecipient } from "@/lib/notifications/current-source-recipient";

const event = {
  sourceAuthority: "COURIER_ORDER", eventType: "COURIER_BOOKING_PENDING_PAYMENT",
  aggregateReference: "order", operationId: "courier-booking-pending:order", safePayload: {},
};
const pending = () => ({ id: "order", customerId: "buyer", orderNumber: "KT-100",
  status: "PENDING", paymentDueAt: new Date(Date.now() + 60_000), payments: [], cashOnDelivery: null });
function fixture(order: unknown) {
  return { order: { findUnique: vi.fn().mockResolvedValue(order) },
    notificationSourceReceipt: { findUnique: vi.fn().mockResolvedValue({ sourceAuthority: event.sourceAuthority,
      sourceEventType: event.eventType, aggregateReference: event.aggregateReference, sourceEventId: event.operationId }) },
    notificationEventIntent: { findUnique: vi.fn().mockResolvedValue(event) },
  } as never;
}

describe("courier pending payment notice truth", () => {
  it("provides the actual deadline rather than a new 24-hour period", async () => {
    const order = pending();
    expect(await resolveRequiredDomainPayload(fixture(order), event)).toMatchObject({
      customerUserId: "buyer", paymentDeadline: expect.stringContaining("SAST"),
      paymentDeadlineIso: order.paymentDueAt.toISOString(),
    });
  });
  it.each(["CONFIRMED", "DELIVERED", "CANCELLED"])("suppresses historically valid requests after %s", async status => {
    const db = fixture({ ...pending(), status });
    await expect(resolveRequiredDomainPayload(db, event)).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_EVENT_SUPERSEDED" });
    expect(await currentRequiredSourceRecipient(db, "receipt", "buyer")).toBe(false);
  });
  it("does not prompt for another payment after a successful receipt even before the booking transition", async () => {
    const db = fixture({ ...pending(), payments: [{ publicReference: "PAY-1" }] });
    await expect(resolveRequiredDomainPayload(db, event)).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_EVENT_SUPERSEDED" });
  });
  it("suppresses requests past their real deadline", async () => {
    const db = fixture({ ...pending(), paymentDueAt: new Date(Date.now() - 1) });
    await expect(resolveRequiredDomainPayload(db, event)).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_EVENT_SUPERSEDED" });
  });
  it("archives inbox content and suppresses only unsent deliveries without deleting history", async () => {
    const db = {
      $executeRaw: vi.fn(),
      notificationSourceReceipt: { findUnique: vi.fn().mockResolvedValue({ id: "receipt", aggregateReference: "order" }) },
      notificationMessage: { findMany: vi.fn().mockResolvedValue([{ id: "message" }]), updateMany: vi.fn() },
      notificationInboxItem: { updateMany: vi.fn() }, notificationDelivery: { updateMany: vi.fn() },
    };
    await supersedeCourierPaymentNotice(db as never, "order");
    expect(db.$executeRaw).toHaveBeenCalledOnce();
    expect(db.notificationInboxItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: "ARCHIVED" }) }));
    expect(db.notificationMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "SUPERSEDED" } }));
    expect(db.notificationDelivery.updateMany).toHaveBeenCalledWith({
      where: { messageId: { in: ["message"] }, status: { in: ["PENDING", "QUEUED", "FAILED_RETRYABLE"] } },
      data: { status: "SUPPRESSED", eligibilityReason: "PAYMENT_REQUEST_SUPERSEDED" },
    });
  });
});
