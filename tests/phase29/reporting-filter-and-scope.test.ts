import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeReportRequest } from "@/lib/reporting/authorization";
import { REPORT_DEFINITIONS } from "@/lib/reporting/contracts";
import { generateReportData, type ReportQueryContext } from "@/lib/reporting/report-generator";

const db = vi.hoisted(() => ({
  order: { findMany: vi.fn() },
  marketplaceStoreOrder: { findMany: vi.fn() },
  paymentReconciliationCase: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db }));

const context = (definitionKey: string, filters: Record<string, unknown> = {}): ReportQueryContext => ({
  definitionKey, requesterUserId: "admin-1", requesterRole: "ADMIN", ownerScope: {}, filters, limit: 100,
});

describe("Report filter and commercial evidence isolation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.order.findMany.mockResolvedValue([]);
    db.marketplaceStoreOrder.findMany.mockResolvedValue([]);
    db.paymentReconciliationCase.findMany.mockResolvedValue([]);
  });

  it("validates report-specific status filters at the request boundary", () => {
    const definition = REPORT_DEFINITIONS["admin-order-volume"];
    expect(normalizeReportRequest({ definition, filters: { status: " DELIVERED " }, outputFormat: "CSV" }).filters).toEqual({ status: "DELIVERED" });
    for (const status of ["PENDING_SETTLEMENT", "*", "delivered", 4, true, null]) {
      expect(() => normalizeReportRequest({ definition, filters: { status }, outputFormat: "CSV" })).toThrow();
    }
    expect(normalizeReportRequest({ definition: REPORT_DEFINITIONS["store-orders"], filters: { status: "SETTLED" }, outputFormat: "JSON" }).filters).toEqual({ status: "SETTLED" });
  });

  it("applies the requested admin status and excludes QA evidence without losing decimal precision", async () => {
    db.order.findMany.mockResolvedValueOnce([{ orderNumber: "KT-LIVE", deliveryType: "PARCEL_DOCUMENT", status: "DELIVERED", priceEstimate: new Prisma.Decimal("900719925474099.91"), createdAt: new Date("2026-12-20T10:00:00Z") }]);
    const result = await generateReportData(context("admin-order-volume", { status: "DELIVERED" }));
    expect(db.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "DELIVERED", isQaAcceptance: false, qaAcceptanceRunId: null } }));
    expect(result.rows[0]).toMatchObject({ "Order Reference": "KT-LIVE", "Total Amount": "900719925474099.91" });
  });

  it("refuses a malformed persisted status rather than widening an export", async () => {
    await expect(generateReportData(context("admin-order-volume", { status: "ANY" }))).rejects.toMatchObject({ code: "INVALID_REPORT_FILTER" });
    expect(db.order.findMany).not.toHaveBeenCalled();
  });

  it("retains customer and store ownership as well as commercial scope and filters", async () => {
    await generateReportData({ ...context("customer-courier-orders", { status: "PENDING" }), ownerScope: { userId: "owner" } });
    expect(db.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { customerId: "owner", status: "PENDING", isQaAcceptance: false, qaAcceptanceRunId: null } }));
    await generateReportData({ ...context("store-orders", { status: "SETTLED" }), ownerScope: { storeId: "store-1" } });
    expect(db.marketplaceStoreOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { storeId: "store-1", status: "SETTLED", isQaAcceptance: false, qaAcceptanceRunId: null, operationalScope: "LIVE" } }));
  });

  it("separates historical PayFast from active Paystack reconciliation and excludes QA and sandbox payments in both", async () => {
    for (const [key, provider] of [["admin-payfast-reconciliation", "PAYFAST"], ["admin-paystack-reconciliation", "PAYSTACK"]] as const) {
      await generateReportData(context(key));
      expect(db.paymentReconciliationCase.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { provider, payment: { isQaAcceptance: false, qaAcceptanceRunId: null, publicReference: { not: { startsWith: "pay_sbox_" } } } } }));
    }
  });
});
