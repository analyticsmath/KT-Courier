import { describe, expect, it } from "vitest";
import { canChangeCollection, collectionBookingNotice, collectionFulfilmentBlock, orderCollectionFulfilmentBlock } from "@/lib/services/collection-slot-fulfilment";
describe("collection capacity fulfilment window", () => {
  const slot = new Date("2026-12-23T08:00:00.000Z");
  it("allows driver assignment before the planned slot but not early physical collection", () => {
    expect(collectionFulfilmentBlock(slot, "DISPATCH", new Date("2026-12-23T07:59:59Z"))).toBeNull();
    expect(collectionFulfilmentBlock(slot, "PICKUP", new Date("2026-12-23T07:59:59Z"))).toContain("not started");
    expect(collectionFulfilmentBlock(slot, "PICKUP", slot)).toBeNull();
  });
  it("does not interpret a legacy marketplace preparation ETA as a reserved parcel collection slot", () => {
    const marketplace = { scheduledFor: slot, marketplaceStoreOrderBridge: { id: "bridge" } };
    const direct = { scheduledFor: slot, marketplaceStoreOrderBridge: null };
    const early = new Date("2026-12-23T07:59:59Z");
    const late = new Date("2026-12-23T08:30:00Z");
    expect(orderCollectionFulfilmentBlock(marketplace, "PICKUP", early)).toBeNull();
    expect(orderCollectionFulfilmentBlock(marketplace, "DISPATCH", late)).toBeNull();
    expect(orderCollectionFulfilmentBlock(direct, "PICKUP", early)).toContain("not started");
    expect(orderCollectionFulfilmentBlock(direct, "DISPATCH", late)).toContain("expired");
  });
  it("holds late-funded bookings for rebooking without treating receipt as unpaid", () => {
    expect(collectionFulfilmentBlock(slot, "DISPATCH", new Date("2026-12-23T08:30:00Z"))).toContain("expired");
    expect(collectionFulfilmentBlock(slot, "PICKUP", new Date("2026-12-23T08:30:00Z"))).toContain("expired");
    expect(collectionFulfilmentBlock(null, "PICKUP")).toBeNull();
  });
  it("explains late payment without misrepresenting a previously reserved window", () => {
    const order = { scheduledFor: slot, status: "CONFIRMED" };
    const end = new Date("2026-12-23T08:30:00Z");
    expect(collectionBookingNotice(order, slot)).toContain("10:00 SAST");
    expect(collectionBookingNotice(order, end)).toContain("No repeat payment");
    expect(collectionBookingNotice({ ...order, status: "PENDING" }, end)).toContain("does not reserve");
    expect(canChangeCollection({ ...order, custodyEstablishedAt: slot })).toBe(false);
    expect(collectionBookingNotice({ ...order, status: "PICKED_UP" }, end)).toBeNull();
    expect(collectionBookingNotice({ ...order, marketplaceStoreOrderBridge: { id: "leg" } }, end)).toBeNull();
  });
});
