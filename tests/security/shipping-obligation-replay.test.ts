import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
const db = vi.hoisted(() => ({
  order: { findUnique: vi.fn() },
  shipmentPackagePolicyDeclaration: { findUnique: vi.fn() },
  shipmentPreparationEvent: { findUnique: vi.fn() },
  shippingPackagePolicyVersion: { findFirst: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
import { acceptShipmentPackagePolicy, assertPackageDeclarationCompliesWithPolicy, recordVendorPreparation } from "@/lib/services/shipping-obligations.service";
const input = {
  orderId: "order-a", actorUserId: "owner-a", policyStableKey: "PARCEL_DELIVERY",
  operationId: "PKGOP-ABCD12345678", classification: "Documents",
  declaredValue: "120.50", currency: "ZAR", packagingConfirmed: true,
};
const declaration = {
  id: "declaration-a", orderId: "order-a", acceptedByUserId: "owner-a",
  policySnapshot: { stableKey: "PARCEL_DELIVERY" }, classification: "Documents",
  declaredValue: new Prisma.Decimal("120.50"), currency: "ZAR",
  fragile: false, highValue: false, insuranceRequested: false, packagingConfirmed: true,
};
const preparation = {
  orderId: "order-a", actorUserId: "owner-a", eventType: "PACKAGING_CONFIRMED" as const,
  operationId: "PREPOP-ABCD12345678", safeNote: "Package sealed",
};
beforeEach(() => {
  vi.resetAllMocks();
  db.order.findUnique.mockResolvedValue({ id: "order-a", customerId: null, store: { ownerUserId: "owner-a" } });
  db.shipmentPackagePolicyDeclaration.findUnique.mockResolvedValue(declaration);
  db.shipmentPreparationEvent.findUnique.mockResolvedValue({
    id: "event-a", actorUserId: "owner-a", eventType: "PACKAGING_CONFIRMED", safeNote: "Package sealed",
    obligation: { orderId: "order-a", preparationDueAt: null },
  });
});
describe("shipping evidence replay must not cross authority or change the accepted facts", () => {
  it("rejects unauthorized declaration access before looking up the operation", async () => {
    await expect(acceptShipmentPackagePolicy({ ...input, actorUserId: "other" })).rejects.toMatchObject({ code: "PACKAGE_DECLARATION_FORBIDDEN" });
    expect(db.shipmentPackagePolicyDeclaration.findUnique).not.toHaveBeenCalled();
  });
  it("replays only an identical authorized declaration", async () => {
    await expect(acceptShipmentPackagePolicy(input)).resolves.toEqual(declaration);
    for (const modified of [{ declaredValue: "130.50" }, { classification: "Other" }, { fragile: true }, { policyStableKey: "OTHER_POLICY" }, { orderId: "order-b" }]) {
      await expect(acceptShipmentPackagePolicy({ ...input, ...modified })).rejects.toMatchObject({ code: "PACKAGE_DECLARATION_OPERATION_CONFLICT" });
    }
    expect(db.shippingPackagePolicyVersion.findFirst).not.toHaveBeenCalled();
  });
  it("rejects unauthorized vendor event access before looking up the operation", async () => {
    await expect(recordVendorPreparation({ ...preparation, actorUserId: "other" })).rejects.toMatchObject({ code: "PREPARATION_FORBIDDEN" });
    expect(db.shipmentPreparationEvent.findUnique).not.toHaveBeenCalled();
  });
  it("replays vendor preparation only for matching actor, order and event facts", async () => {
    await expect(recordVendorPreparation(preparation)).resolves.toMatchObject({ id: "event-a" });
    await expect(recordVendorPreparation({ ...preparation, eventType: "HANDOFF_READY" })).rejects.toMatchObject({ code: "PREPARATION_OPERATION_CONFLICT" });
    await expect(recordVendorPreparation({ ...preparation, orderId: "order-b" })).rejects.toMatchObject({ code: "PREPARATION_OPERATION_CONFLICT" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it("rejects normalized prohibited descriptions and zero high-value declarations", () => {
    const policy = { prohibitedClassifications: ["Hazardous"], highValueDeclarationRequired: true };
    expect(() => assertPackageDeclarationCompliesWithPolicy(policy, { classification: "  HAZARDOUS ", packagingConfirmed: true })).toThrow("PACKAGE_CLASSIFICATION_PROHIBITED");
    expect(() => assertPackageDeclarationCompliesWithPolicy(policy, { classification: "Documents", highValue: true, declaredValue: "0", packagingConfirmed: true })).toThrow("PACKAGE_DECLARED_VALUE_REQUIRED");
  });
});
