import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { projectCustomerTrackingStoreOrder, type CustomerTrackingRow } from "@/lib/services/marketplace-delivery-tracking.service";

const base: CustomerTrackingRow = {
  marketplaceOrderReference: "morder_1",
  customerUserId: "customer_1",
  guestConfirmationHash: null,
  marketplaceStatus: "CONFIRMED",
  storeOrderReference: "store_order_1",
  storeName: "Market A",
  storeSlug: "market-a",
  preparationStatus: "HANDED_OFF",
  resolutionStatus: "CLEAR",
  bridgeStatus: "IN_TRANSIT",
  courierOrderReference: "KT-1",
  courierStatus: "IN_TRANSIT",
  assignmentStatus: "ACCEPTED",
  locationLatitude: new Prisma.Decimal("-33.9249"),
  locationLongitude: new Prisma.Decimal("18.4241"),
  locationObservedAt: new Date("2026-08-04T10:00:00.000Z"),
  proofMethod: null,
  proofDeliveredAt: null,
};

describe("marketplace customer tracking projection", () => {
  it("coarsens active-transit location and omits it after delivery", () => {
    expect(projectCustomerTrackingStoreOrder(base, new Date("2026-08-04T10:01:00Z")).liveLocation).toEqual({
      latitude: -33.92,
      longitude: 18.42,
      observedAt: "2026-08-04T10:00:00.000Z",
    });
    expect(projectCustomerTrackingStoreOrder({ ...base, courierStatus: "DELIVERED", bridgeStatus: "DELIVERED" }).liveLocation).toBeNull();
  });
  it("does not expose stale or future GPS points while an order remains in transit", () => {
    expect(projectCustomerTrackingStoreOrder(base, new Date("2026-08-04T10:04:00Z")).liveLocation).toBeNull();
    expect(projectCustomerTrackingStoreOrder(base, new Date("2026-08-04T09:56:00Z")).liveLocation).toBeNull();
  });
  it("does not expose a stale bridge's location after cancellation or reassignment", () => {
    const now = new Date("2026-08-04T10:01:00Z");
    for (const change of [{ marketplaceStatus: "CANCELLED" }, { assignmentStatus: "ASSIGNED" }, { assignmentStatus: "REVOKED" }, { acceptanceStatus: "REJECTED" }]) {
      expect(projectCustomerTrackingStoreOrder({ ...base, ...change }, now).liveLocation).toBeNull();
    }
  });
  it("shows cash still due, collected or cancelled without confusing bank remittance with customer debt", () => {
    const cash = { ...base, cashObligation: new Prisma.Decimal("60.01"), cashCollected: new Prisma.Decimal(0), cashStatus: "READY" };
    expect(projectCustomerTrackingStoreOrder(cash).cashOnDelivery).toEqual({ obligation: "60.01", collected: "0.00", outstanding: "60.01", status: "READY" });
    expect(projectCustomerTrackingStoreOrder({ ...cash, cashCollected: new Prisma.Decimal("60.01"), cashStatus: "COLLECTED" }).cashOnDelivery?.outstanding).toBe("0.00");
    expect(projectCustomerTrackingStoreOrder({ ...cash, cashStatus: "CANCELLED" }).cashOnDelivery?.outstanding).toBe("0.00");
    expect(projectCustomerTrackingStoreOrder({ ...cash, acceptanceStatus: "REJECTED", cashStatus: null }).cashOnDelivery).toMatchObject({ status: "CANCELLED", outstanding: "0.00" });
    expect(projectCustomerTrackingStoreOrder(base).cashOnDelivery).toBeNull();
  });
  it("never shows a cash collection still due after the marketplace order has been cancelled", () => {
    const row = { ...base, marketplaceStatus: "CANCELLED", cashObligation: new Prisma.Decimal("99.00"), cashCollected: new Prisma.Decimal(0), cashStatus: "PENDING" };
    expect(projectCustomerTrackingStoreOrder(row).cashOnDelivery).toEqual({ obligation: "99.00", collected: "0.00", outstanding: "0.00", status: "CANCELLED" });
  });
  it("reports privately stored photo evidence only after delivery without exposing its file reference", () => {
    const pending = { ...base, proofMethod: "OTP", proofDeliveredAt: new Date("2026-08-04T11:00:00.000Z"), proofPhotoRecorded: true };
    expect(projectCustomerTrackingStoreOrder(pending).proofOfDelivery).toBeNull();
    const delivered = projectCustomerTrackingStoreOrder({ ...pending, courierStatus: "DELIVERED" });
    expect(delivered.proofOfDelivery).toEqual({ method: "OTP", deliveredAt: "2026-08-04T11:00:00.000Z", photoEvidenceRecorded: true });
    expect(JSON.stringify(delivered)).not.toMatch(/evidenceReference|recipientName|recipientPhone|private-media|latitude|longitude/i);
    expect(projectCustomerTrackingStoreOrder({ ...pending, courierStatus: "DELIVERED", proofPhotoRecorded: false }).proofOfDelivery).toMatchObject({ photoEvidenceRecorded: false });
  });
  it("retains customer-safe POD at DELIVERED and COMPLETED without retaining courier GPS", () => {
    const confirmed = { ...base, proofMethod: "OTP", proofDeliveredAt: new Date("2026-08-04T11:00:00.000Z") };
    expect(projectCustomerTrackingStoreOrder(confirmed).proofOfDelivery).toBeNull();
    for (const terminal of ["DELIVERED", "COMPLETED"]) {
      const view = projectCustomerTrackingStoreOrder({ ...confirmed, courierStatus: terminal });
      expect(view.liveLocation).toBeNull();
      expect(view.proofOfDelivery).toEqual({ method: "OTP", deliveredAt: "2026-08-04T11:00:00.000Z", photoEvidenceRecorded: false });
      expect(JSON.stringify(view)).not.toMatch(/recipientPhone|otpCode|evidenceReference/);
    }
  });
});
