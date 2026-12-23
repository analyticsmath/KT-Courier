import { beforeEach, describe, it, expect, vi } from "vitest";
import { Prisma } from "@prisma/client";
const db = vi.hoisted(() => ({
  order: { findMany: vi.fn() },
  storeEarningCommissionCharge: { findMany: vi.fn() },
  subscriptionInvoice: { findMany: vi.fn() },
  managedMarketingRequest: { findMany: vi.fn() },
  paymentRefund: { findMany: vi.fn() },
}));
const access = vi.hoisted(() => vi.fn());
const split = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/courier-payment-split-summary", () => ({ describeCourierOrderPaymentSplitFromDb: split }));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: access }));
import {
  storeExpenses,
  expenseCsv,
  expenseDates,
  ExpenseQuerySchema,
} from "@/lib/client-platform/expenses.service";
const date = new Date("2026-10-01T12:00:00Z"),
  query = { from: "2026-10-01", to: "2026-10-02" };
beforeEach(() => {
  vi.resetAllMocks();
  split.mockResolvedValue(null);
  access.mockResolvedValue({ store: { id: "business", name: "Store" } });
  Object.values(db).forEach((d) => d.findMany.mockResolvedValue([]));
});
describe("business expense history", () => {
  it("scopes every source to the actual Finance business", async () => {
    await storeExpenses("employee", query, "business");
    expect(access).toHaveBeenCalledWith("employee", "finance.reports", "business");
    expect(db.order.findMany.mock.calls[0][0].where).toMatchObject({ storeId: "business", source: "STORE", marketplaceStoreOrderBridge: { is: null } });
    expect(
      db.subscriptionInvoice.findMany.mock.calls[0][0].where.contract.storeId,
    ).toBe("business");
    expect(
      db.managedMarketingRequest.findMany.mock.calls[0][0].where.storeId,
    ).toBe("business");
  });
  it("counts a COD deposit once and retains the unpaid cash component", async () => {
    db.order.findMany.mockResolvedValue([
      {
        id: "o",
        createdAt: date,
        orderNumber: "KT-1",
        status: "CONFIRMED",
        priceEstimate: new Prisma.Decimal(179),
        cashOnDelivery: {
          digitalPaid: new Prisma.Decimal("89.50"),
          cashCollected: new Prisma.Decimal(0),
        },
        payments: [{ amount: new Prisma.Decimal("89.50") }],
      },
    ]);
    split.mockResolvedValue({ totalZar: "179.00", walletPaidZar: "0.00", providerPaidZar: "89.50", cashCollectedZar: "0.00" });
    const r = await storeExpenses("employee", query);
    expect(r.totals).toEqual({
      recorded: "179.00",
      paid: "89.50",
      outstanding: "89.50",
    });
    expect(r.rows[0].status).toBe("PARTIAL");
    expect(r.rows[0]).toMatchObject({ providerPaidAmount: "89.50", walletPaidAmount: "0.00", driverCashCollectedAmount: "0.00" });
  });
  it("counts verified wallet plus provider funding once and does not offset unpaid obligations with overpayments", async () => {
    db.order.findMany.mockResolvedValue([
      { id: "split", createdAt: date, orderNumber: "KT-SPLIT", status: "CONFIRMED", priceEstimate: new Prisma.Decimal(90) },
      { id: "unpaid", createdAt: date, orderNumber: "KT-UNPAID", status: "PENDING", priceEstimate: new Prisma.Decimal(20) },
    ]);
    split.mockImplementation(async (_db, id) => id === "split"
      ? { totalZar: "90.00", walletPaidZar: "30.00", providerPaidZar: "60.00", cashCollectedZar: "0.00" } : null);
    const result = await storeExpenses("employee", query);
    expect(result.totals).toEqual({ recorded: "110.00", paid: "90.00", outstanding: "20.00" });
    expect(result.rows.find(row => row.reference === "KT-SPLIT")?.status).toBe("PAID");
  });
  it("adds completed refund credits and excludes unpaid voided orders", async () => {
    db.order.findMany.mockResolvedValue([
      {
        id: "o",
        createdAt: date,
        orderNumber: "KT-1",
        status: "CANCELLED",
        priceEstimate: new Prisma.Decimal(100),
        cashOnDelivery: null,
        payments: [],
      },
    ]);
    db.paymentRefund.findMany.mockResolvedValue([
      {
        id: "r",
        publicReference: "REF-1",
        completedAt: date,
        amount: new Prisma.Decimal(25),
      },
    ]);
    const r = await storeExpenses("employee", query);
    expect(r.totals.recorded).toBe("-25.00");
    expect(r.totals.paid).toBe("-25.00");
    expect(db.paymentRefund.findMany.mock.calls[0][0].where).toMatchObject({ beneficiaryStoreId: "business", status: "SUCCEEDED", completionLedgerJournalId: { not: null } });
  });
  it("keeps campaign proposals and unverified receipts out of expenses and amounts due", async () => {
    const ad = { createdAt: date, priceSnapshot: new Prisma.Decimal(100), taxSnapshot: new Prisma.Decimal("0.15"), objective: "Store", billingEvidence: null };
    db.managedMarketingRequest.findMany.mockResolvedValue([
      { ...ad, id: "a", status: "SUBMITTED" }, { ...ad, id: "b", status: "UNDER_REVIEW" },
      { ...ad, id: "c", status: "APPROVED", payment: { id: "p", status: "SUCCEEDED", reconciliationStatus: "CLEAR" } },
      { ...ad, id: "d", status: "APPROVED" }, { ...ad, id: "e", status: "REJECTED" },
    ]);
    const result = await storeExpenses("employee", query);
    expect(result.totals).toEqual({ recorded: "115.00", paid: "0.00", outstanding: "115.00" });
    expect(result.rows.map(row => row.status)).toEqual(["PENDING_APPROVAL", "PENDING_APPROVAL", "RECONCILIATION_REQUIRED", "UNPAID", "VOID"]);
    const review = await storeExpenses("employee", { ...query, status: "RECONCILIATION_REQUIRED" });
    expect(review.rows).toHaveLength(1);
    expect(review.totals).toEqual({ recorded: "0.00", paid: "0.00", outstanding: "0.00" });
  });
  it("does not silently truncate a financial total", async () => {
    db.order.findMany.mockResolvedValue(Array(5001).fill({}));
    await expect(storeExpenses("employee", query)).rejects.toMatchObject({
      code: "EXPENSE_RANGE_TOO_LARGE",
    });
  });
  it("rejects reversed or oversized date ranges", () => {
    expect(() =>
      expenseDates(
        ExpenseQuerySchema.parse({ from: "2026-10-02", to: "2026-10-01" }),
      ),
    ).toThrow();
    expect(() =>
      expenseDates(
        ExpenseQuerySchema.parse({ from: "2020-01-01", to: "2026-10-01" }),
      ),
    ).toThrow();
  });
  it("neutralizes spreadsheet formulas and quotes multiline text", () => {
    const csv = expenseCsv([
      {
        id: "x",
        date: date.toISOString(),
        type: "ADVERTISING",
        description: '=HYPERLINK("bad")\nline',
        reference: "@SUM(1)",
        amount: "10.00",
        paidAmount: "0.00",
        status: "UNPAID",
      },
    ]);
    expect(csv).toContain('"\'=HYPERLINK(""bad"")\nline"');
    expect(csv).toContain('"\'@SUM(1)"');
  });
  it("denies missing Finance access before reading records", async () => {
    access.mockRejectedValue(Error("denied"));
    await expect(storeExpenses("other", query)).rejects.toThrow("denied");
    expect(db.order.findMany).not.toHaveBeenCalled();
  });
});

it("uses Johannesburg midnight for date filtering and exported dates", () => {
  const range = expenseDates(ExpenseQuerySchema.parse({ from: "2026-10-02", to: "2026-10-02" }));
  expect(range.start.toISOString()).toBe("2026-10-01T22:00:00.000Z");
  expect(range.end.toISOString()).toBe("2026-10-02T22:00:00.000Z");
  const csv = expenseCsv([{ id: "1", date: "2026-10-01T22:01:00.000Z", type: "DELIVERY", description: "Courier", reference: "O-1", amount: "10.00", paidAmount: "10.00", status: "PAID" }]);
  expect(csv).toContain("Date (SAST)");
  expect(csv).toContain('"2026-10-02"');
});
