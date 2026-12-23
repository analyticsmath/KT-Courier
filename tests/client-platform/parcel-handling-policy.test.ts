import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { prepareParcelHandlingDeclaration, persistParcelHandlingDeclaration } from "@/lib/services/parcel-handling.service";
import { ParcelHandlingDeclarationSchema } from "@/lib/commercial/parcel-handling-contract";
const tx = {
  $executeRaw: vi.fn(),
  shippingPackagePolicyVersion: { findFirst: vi.fn() },
  shipmentPackagePolicyDeclaration: { create: vi.fn() },
};
const client = tx as unknown as Prisma.TransactionClient;
const policy = {
  id: "policy-2", stableKey: "PARCEL_DELIVERY", versionNumber: 2, status: "ACTIVE",
  prohibitedClassifications: ["Hazardous"], fragileHandlingRequired: true,
  highValueDeclarationRequired: true, declaredValueMinimum: null, declaredValueMaximum: new Prisma.Decimal("5000"),
  insuranceMode: "CLIENT_VALUE_REQUIRED", insuranceCoverageLimit: null, packagingRequirements: { instructions: "Secure the contents", allowedClassifications: [{id: "DOCUMENTS", label: "Documents"}] },
  acceptanceRequired: true, claimsEvidenceRequired: true,
};
const input = ParcelHandlingDeclarationSchema.parse({
  policyVersion: 2, classification: "DOCUMENTS", fragile: false, highValue: true,
  declaredValue: "100.25", packagingConfirmed: true, insuranceRequested: true,
});
beforeEach(() => { vi.resetAllMocks(); tx.shippingPackagePolicyVersion.findFirst.mockResolvedValue(policy); });
describe("pre-booking package and handling policy", () => {
  it("requires the exact effective policy version, not a buyer-selected policy", async () => {
    await expect(prepareParcelHandlingDeclaration(client, undefined)).rejects.toMatchObject({ code: "PARCEL_HANDLING_POLICY_CHANGED" });
    await expect(prepareParcelHandlingDeclaration(client, { ...input, policyVersion: 1 })).rejects.toMatchObject({ code: "PARCEL_HANDLING_POLICY_CHANGED" });
    expect(tx.shippingPackagePolicyVersion.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ stableKey: "PARCEL_DELIVERY", status: "ACTIVE" }), orderBy: { versionNumber: "desc" } }));
    expect(tx.$executeRaw).toHaveBeenCalled();
  });
  it("keeps approved policy rules enforced on the server independently of the form", async () => {
    await expect(prepareParcelHandlingDeclaration(client, { ...input, classification: "hazardous" })).rejects.toMatchObject({ code: "PACKAGE_CLASSIFICATION_PROHIBITED" });
    await expect(prepareParcelHandlingDeclaration(client, { ...input, declaredValue: "0" })).rejects.toMatchObject({ code: "PACKAGE_DECLARED_VALUE_REQUIRED" });
    await expect(prepareParcelHandlingDeclaration(client, { ...input, declaredValue: "6000" })).rejects.toMatchObject({ code: "PACKAGE_DECLARED_VALUE_ABOVE_POLICY" });
    await expect(prepareParcelHandlingDeclaration(client, { ...input, classification: "Hazardous in box" })).rejects.toMatchObject({ code: "PACKAGE_CLASSIFICATION_REVIEW_REQUIRED" });
    await expect(prepareParcelHandlingDeclaration(client, { ...input, classification: "UNCERTAIN" })).rejects.toMatchObject({ code: "PACKAGE_CLASSIFICATION_REVIEW_REQUIRED" });
    expect(ParcelHandlingDeclarationSchema.safeParse({ ...input, packagingConfirmed: false }).success).toBe(false);
  });
  it("persists the accepted policy snapshot and declaration through the same booking transaction", async () => {
    const prepared = await prepareParcelHandlingDeclaration(client, input, new Date("2026-12-22T12:00:00Z"));
    expect(prepared).toMatchObject({ policyVersionId: "policy-2", classification: "DOCUMENTS", policySnapshot: { versionNumber: 2, packagingInstructions: "Secure the contents", stableKey: "PARCEL_DELIVERY" } });
    await persistParcelHandlingDeclaration(client, prepared!, "order-1", "customer-1");
    expect(tx.shipmentPackagePolicyDeclaration.create).toHaveBeenCalledWith({ data: expect.objectContaining({ orderId: "order-1", acceptedByUserId: "customer-1", policyVersionId: "policy-2", operationId: "PKGOP-BOOK-ORDER-1" }) });
  });
  it("does not invent a business policy where the owner has not activated one", async () => {
    tx.shippingPackagePolicyVersion.findFirst.mockResolvedValue(null);
    await expect(prepareParcelHandlingDeclaration(client, undefined)).rejects.toMatchObject({ code: "PARCEL_HANDLING_POLICY_UNAVAILABLE" });
    await expect(prepareParcelHandlingDeclaration(client, input)).rejects.toMatchObject({ code: "PARCEL_HANDLING_POLICY_UNAVAILABLE" });
  });
});
