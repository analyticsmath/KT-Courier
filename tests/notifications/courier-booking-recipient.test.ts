import { describe, expect, it, vi } from "vitest";
import { resolveCourierBookingRecipient } from "@/lib/notifications/courier-booking-recipient";
const order = { id: "o", customerId: null, orderNumber: "KT-1", storeId: "s" };
function fixture(active: boolean, permissions: string[] = ["orders"]) {
  return {
    store: { findUnique: vi.fn().mockResolvedValue({ id: "s", ownerUserId: "owner", status: "ACTIVE", ownerUser: { id: "owner", role: "STORE", status: "ACTIVE" } }) },
    orderStatusHistory: { findFirst: vi.fn().mockResolvedValue({ actorUserId: "booker", status: "PENDING" }) },
    storeEmployeeMembership: { findFirst: vi.fn().mockResolvedValue(active ? { permissions, user: { status: "ACTIVE", role: "CUSTOMER" } } : null) },
  };
}
describe("direct store courier recipient", () => {
  it("binds the committed booker to the explicit authorized store workspace", async () => {
    const db = fixture(true);
    expect(await resolveCourierBookingRecipient(db as never, order)).toEqual({ customerUserId: "booker", orderNumber: "KT-1", storeCourierActionRoute: "/store/orders/o?storeId=s" });
    expect(db.storeEmployeeMembership.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "booker", storeId: "s", status: "ACTIVE" } }));
  });
  it("never sends to a revoked or unauthorized booker; the active owner remains the purchaser", async () => {
    for (const db of [fixture(false), fixture(true, ["marketing"])]) {
      expect(await resolveCourierBookingRecipient(db as never, order)).toMatchObject({ customerUserId: "owner" });
    }
  });
  it("preserves the existing direct customer recipient, including orders with a seller reference", async () => {
    const db = fixture(true);
    expect(await resolveCourierBookingRecipient(db as never, { ...order, customerId: "buyer" })).toEqual({ customerUserId: "buyer", orderNumber: "KT-1" });
    expect(db.store.findUnique).not.toHaveBeenCalled();
  });
});
