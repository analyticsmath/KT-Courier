import { describe, expect, it, vi } from "vitest";
import { resolveRequiredDomainPayload } from "@/lib/notifications/required-domain-payload";
import { supersedeCollectionNotice, supersedeCourierPaymentNotice } from "@/lib/notifications/courier-pending-payment-notice";
import { currentRequiredSourceRecipient } from "@/lib/notifications/current-source-recipient";

const event = {
  sourceAuthority: "COURIER_ORDER", eventType: "COURIER_BOOKING_PENDING_PAYMENT",
  aggregateReference: "order", operationId: "courier-booking-pending:order", safePayload: {},
};
const pending = () => ({ id: "order", customerId: "buyer", orderNumber: "KT-100",
  status: "PENDING", paymentDueAt: new Date(Date.now() + 60_000), payments: [], cashOnDelivery: null });
function fixture(order: unknown, intent: typeof event & { safePayload: { scheduledFor?: string; sourceEventId?: string } } = event) {
  return { order: { findUnique: vi.fn().mockResolvedValue(order) },
    paymentStatusHistory: { findUnique: vi.fn().mockResolvedValue({ toStatus: "FAILED", payment: { orderId: "order" } }) },
    orderStatusHistory: { findUnique: vi.fn().mockResolvedValue({ orderId: "order", note: "Collection rescheduled to " + intent.safePayload.scheduledFor }) },
    notificationSourceReceipt: { findUnique: vi.fn().mockResolvedValue({ sourceAuthority: intent.sourceAuthority,
      sourceEventType: intent.eventType, aggregateReference: intent.aggregateReference, sourceEventId: intent.operationId }) },
    notificationEventIntent: { findUnique: vi.fn().mockResolvedValue(intent), findFirst: vi.fn().mockResolvedValue(intent) },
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
      notificationSourceReceipt: { findMany: vi.fn().mockResolvedValue([{ id: "pending" }, { id: "failed" }]) },
      notificationMessage: { findMany: vi.fn().mockResolvedValue([{ id: "message" }]), updateMany: vi.fn() },
      notificationInboxItem: { updateMany: vi.fn() }, notificationDelivery: { updateMany: vi.fn() },
    };
    await supersedeCourierPaymentNotice(db as never, "order");
    expect(db.$executeRaw).toHaveBeenCalledOnce();
    expect(db.notificationSourceReceipt.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      sourceAuthority: "COURIER_ORDER", aggregateReference: "order",
      sourceEventType: { in: ["COURIER_BOOKING_PENDING_PAYMENT", "COURIER_PAYMENT_FAILED"] },
    } }));
    expect(db.notificationMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sourceReceiptId: { in: ["pending", "failed"] } },
    }));
    expect(db.notificationInboxItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: "ARCHIVED" }) }));
    expect(db.notificationMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "SUPERSEDED" } }));
    expect(db.notificationDelivery.updateMany).toHaveBeenCalledWith({
      where: { messageId: { in: ["message"] }, status: { in: ["PENDING", "QUEUED", "FAILED_RETRYABLE"] } },
      data: { status: "SUPPRESSED", eligibilityReason: "PAYMENT_REQUEST_SUPERSEDED" },
    });
  });
});

describe("retry requests and updated collection slots", () => {
  const failed = { ...event, eventType: "COURIER_PAYMENT_FAILED",
    operationId: "courier-payment-failed:order:attempt", safePayload: { sourceEventId: "attempt" } };
  it("keeps the original deadline on an actionable retry", async () => {
    const order = pending();
    expect(await resolveRequiredDomainPayload(fixture(order, failed), failed)).toMatchObject({
      paymentDeadlineIso: order.paymentDueAt.toISOString(), paymentDeadline: expect.stringContaining("SAST"),
    });
  });
  it.each([{ status: "CANCELLED" }, { status: "CONFIRMED" }, { payments: [{ publicReference: "paid" }] },
    { paymentDueAt: new Date(0) }])("suppresses a late failed-attempt retry after %j", async state => {
    const db = fixture({ ...pending(), ...state }, failed);
    await expect(resolveRequiredDomainPayload(db, failed)).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_EVENT_SUPERSEDED" });
    expect(await currentRequiredSourceRecipient(db, "receipt", "buyer")).toBe(false);
  });
  it("archives stale collection instructions without suppressing an outstanding payment request", async () => {
    const db = {
      $executeRaw: vi.fn(),
      notificationSourceReceipt: { findMany: vi.fn().mockResolvedValue([{ id: "old" }]) },
      notificationMessage: { findMany: vi.fn().mockResolvedValue([{ id: "changed" }]), updateMany: vi.fn() },
      notificationInboxItem: { updateMany: vi.fn() }, notificationDelivery: { updateMany: vi.fn() },
    };
    await supersedeCollectionNotice(db as never, "order");
    expect(db.notificationSourceReceipt.findMany.mock.calls[0][0].where).toEqual({
      sourceAuthority: "COURIER_ORDER", aggregateReference: "order", sourceEventType: { in: ["COURIER_COLLECTION_RESCHEDULED"] },
    });
    expect(db.notificationInboxItem.updateMany.mock.calls[0][0].data.state).toBe("ARCHIVED");
    expect(db.notificationDelivery.updateMany.mock.calls[0][0]).toMatchObject({
      where: { messageId: { in: ["changed"] }, status: { in: ["PENDING", "QUEUED", "FAILED_RETRYABLE"] } },
      data: { status: "SUPPRESSED", eligibilityReason: "COLLECTION_SLOT_SUPERSEDED" },
    });
  });
  it("does not revive an old reschedule when the same clock time is selected again", async () => {
    const scheduledFor = new Date(Date.now() + 3_600_000);
    const notice = { ...event, eventType: "COURIER_COLLECTION_RESCHEDULED", operationId: "courier-collection-rescheduled:first",
      safePayload: { scheduledFor: scheduledFor.toISOString(), sourceEventId: "first" } };
    const db = fixture({ ...pending(), scheduledFor }, notice) as { notificationEventIntent: { findFirst: ReturnType<typeof vi.fn> } };
    db.notificationEventIntent.findFirst.mockResolvedValue({ operationId: "courier-collection-rescheduled:third" });
    expect(await currentRequiredSourceRecipient(db as never, "receipt", "buyer")).toBe(false);
  });
  it("expires changed slots at the end of the window or when the parcel progresses", async () => {
    const scheduledFor = new Date(Date.now() + 3_600_000);
    const notice = { ...event, eventType: "COURIER_COLLECTION_RESCHEDULED", operationId: "courier-collection-rescheduled:slot",
      safePayload: { scheduledFor: scheduledFor.toISOString(), sourceEventId: "slot" } };
    const order = { ...pending(), scheduledFor };
    await expect(resolveRequiredDomainPayload(fixture(order, notice), notice)).resolves.toMatchObject({
      collectionEndsAtIso: new Date(scheduledFor.getTime() + 1_800_000).toISOString(),
    });
    for (const status of ["CANCELLED", "PICKED_UP", "DELIVERED", "FAILED"]) {
      expect(await currentRequiredSourceRecipient(fixture({ ...order, status }, notice), "receipt", "buyer")).toBe(false);
    }
    const expired = { ...notice, safePayload: { ...notice.safePayload, scheduledFor: new Date(0).toISOString() } };
    expect(await currentRequiredSourceRecipient(fixture({ ...order, scheduledFor: new Date(0) }, expired), "receipt", "buyer")).toBe(false);
  });
});
