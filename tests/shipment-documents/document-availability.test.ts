import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  db: {
    order: { findUnique: vi.fn() },
    shipmentDocument: { findMany: vi.fn() },
  },
  profile: vi.fn(),
  readiness: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: f.db }));
vi.mock("@/lib/services/company-profile.service", () => ({
  currentCompanyProfileWithDb: f.profile,
  captureIssuerSnapshotInTx: vi.fn(),
  CompanyProfileRequiredError: class extends Error {},
}));
vi.mock("@/lib/services/courier-payment-readiness.service", () => ({
  getCourierPaymentReadiness: f.readiness,
}));

import { getOrderDocumentAvailability } from "@/lib/shipment-documents/service";

beforeEach(() => {
  vi.resetAllMocks();
  f.profile.mockResolvedValue({ id: "issuer" });
  f.db.order.findUnique.mockResolvedValue({ id: "courier", status: "CONFIRMED", marketplaceStoreOrderBridge: { id: "bridge" }, proofOfDelivery: null });
  f.db.shipmentDocument.findMany.mockResolvedValue([]);
});

describe("marketplace waybill availability uses the same funding authority as issuance", () => {
  it("does not present a marketplace waybill as eligible when payment is held or reversed", async () => {
    f.readiness.mockResolvedValue({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
    const availability = await getOrderDocumentAvailability("courier");
    expect(f.readiness).toHaveBeenCalledWith("courier", f.db);
    expect(availability.waybill).toMatchObject({ eligible: false, issued: false, reasonUnavailable: expect.stringContaining("verification") });
    expect(availability.pod.eligible).toBe(false);
  });
  it.each(["PAID", "DEPOSIT_PAID_CASH_DUE"])("makes issuance available for a verified marketplace payment state %s", async status => {
    f.readiness.mockResolvedValue({ status, dispatchEligible: true });
    expect((await getOrderDocumentAvailability("courier")).waybill).toMatchObject({ eligible: true, reasonUnavailable: null });
  });
});
