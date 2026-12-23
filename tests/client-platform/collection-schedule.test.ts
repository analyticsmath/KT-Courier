import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { collectionSlot, CollectionScheduleSchema } from "@/lib/client-platform/collection-schedule";
import { assertCollectionSlotAvailable } from "@/lib/client-platform/collection-schedule.server";
import { INITIAL_DELIVERY } from "@/lib/client-platform/initial-delivery";
import { parseJohannesburgLocalTime } from "@/lib/dashboard-insights/dashboard-period";

const schedule = CollectionScheduleSchema.parse({
  weekdays: [1, 2, 3, 4, 5], opens: "08:00", closes: "17:00",
  capacityPerSlot: 1, leadHours: 2, advanceDays: 10, closedDates: ["2026-12-25"],
});
const now = new Date("2026-12-22T06:00:00Z");
const local = (s: string) => parseJohannesburgLocalTime(s)!;
const quote = { ruleSnapshot: { serviceKey: "CLIENT_ECONOMY", configurationId: "config" }, originRegionId: "region" };
function database(count: number, policy: unknown = schedule) {
  const tx = {
    deliveryServiceDefinition: { findFirst: vi.fn().mockResolvedValue({ pricingPolicy: { ...INITIAL_DELIVERY[0], collectionSchedule: policy } }) },
    deliveryRegion: { findUnique: vi.fn().mockResolvedValue({ active: true, province: "Gauteng" }) },
    order: { count: vi.fn().mockResolvedValue(count) },
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
  return { tx, db: tx as unknown as Prisma.TransactionClient };
}

describe("scheduled collection in the operating timezone", () => {
  it("accepts an aligned Johannesburg slot and checks its full window", () => {
    const scheduled = local("2026-12-22T10:00");
    expect(collectionSlot(schedule, scheduled, now)).toEqual({ start: new Date("2026-12-22T08:00:00Z"), end: new Date("2026-12-22T08:30:00Z") });
    for (const time of ["2026-12-22T09:30", "2026-12-22T17:00", "2026-12-22T10:01", "2026-12-25T10:00", "2026-12-26T10:00", "2027-01-04T10:00"]) {
      expect(collectionSlot(schedule, local(time), now)).toBeNull();
    }
  });
  it("validates the service schedule rather than accepting impossible dates or capacities", () => {
    for (const invalid of [{ ...schedule, closes: "07:30" }, { ...schedule, capacityPerSlot: 0 }, { ...schedule, closedDates: ["2026-02-29"] }, { ...schedule, weekdays: [1, 1] }]) {
      expect(CollectionScheduleSchema.safeParse(invalid).success).toBe(false);
    }
  });
  it("locks the service configuration and slot before counting pending and accepted reservations", async () => {
    const { tx, db } = database(0);
    await assertCollectionSlotAvailable(db, quote, local("2026-12-22T10:00"), false, now);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(tx.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(tx.order.count.mock.invocationCallOrder[0]!);
    expect(tx.order.count).toHaveBeenCalledWith({ where: {
      isQaAcceptance: false,
      marketplaceStoreOrderBridge: null,
      scheduledFor: { gte: new Date("2026-12-22T08:00Z"), lt: new Date("2026-12-22T08:30Z") },
      status: { notIn: ["CANCELLED", "FAILED"] },
      pricingQuote: { is: { originRegionId: "region", ruleSnapshot: { path: ["serviceKey"], equals: "CLIENT_ECONOMY" } } },
    } });
  });
  it("rejects the last-slot competitor and does not allow unconfigured scheduling", async () => {
    await expect(assertCollectionSlotAvailable(database(1).db, quote, local("2026-12-22T10:00"), false, now)).rejects.toMatchObject({ code: "COLLECTION_SLOT_FULL" });
    const unconfigured = database(0, null);
    await expect(assertCollectionSlotAvailable(unconfigured.db, quote, local("2026-12-22T10:00"), false, now)).rejects.toMatchObject({ code: "COLLECTION_SCHEDULE_UNAVAILABLE" });
    expect(unconfigured.tx.order.count).not.toHaveBeenCalled();
  });
});
