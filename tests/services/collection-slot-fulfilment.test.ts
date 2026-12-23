import { describe, expect, it } from "vitest";
import { collectionFulfilmentBlock } from "@/lib/services/collection-slot-fulfilment";
describe("collection capacity fulfilment window", () => {
  const slot = new Date("2026-12-23T08:00:00.000Z");
  it("allows driver assignment before the planned slot but not early physical collection", () => {
    expect(collectionFulfilmentBlock(slot, "DISPATCH", new Date("2026-12-23T07:59:59Z"))).toBeNull();
    expect(collectionFulfilmentBlock(slot, "PICKUP", new Date("2026-12-23T07:59:59Z"))).toContain("not started");
    expect(collectionFulfilmentBlock(slot, "PICKUP", slot)).toBeNull();
  });
  it("holds late-funded bookings for rebooking without treating receipt as unpaid", () => {
    expect(collectionFulfilmentBlock(slot, "DISPATCH", new Date("2026-12-23T08:30:00Z"))).toContain("expired");
    expect(collectionFulfilmentBlock(slot, "PICKUP", new Date("2026-12-23T08:30:00Z"))).toContain("expired");
    expect(collectionFulfilmentBlock(null, "PICKUP")).toBeNull();
  });
});
