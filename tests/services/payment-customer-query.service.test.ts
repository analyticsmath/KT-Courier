import { PaymentError } from "@/lib/payments/errors";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  paymentFindFirst: vi.fn(),
  paymentFindUnique: vi.fn(),
  orderFindFirst: vi.fn(),
  resolve: vi.fn(),
  stores: vi.fn(),
  memberships: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    payment: {
      findFirst: mocks.paymentFindFirst,
      findUnique: mocks.paymentFindUnique,
    },
    order: { findFirst: mocks.orderFindFirst },
    store: { findMany: mocks.stores },
    storeEmployeeMembership: { findMany: mocks.memberships },
  },
}));
vi.mock("@/lib/services/payment-subject.service", () => ({
  resolveOrderPaymentSubject: mocks.resolve,
}));
import {
  getAuthorizedParcelReturnStoreId,
  getCustomerPaymentPage,
  getCustomerPaymentStatus,
} from "@/lib/services/payment-customer-query.service";

const payment = {
  publicReference: "pay_abcdefghijklmnop",
  provider: "PAYFAST",
  status: "REQUIRES_ACTION",
  amount: new Prisma.Decimal("10.00"),
  updatedAt: new Date("2026-07-17T00:00:00Z"),
  order: { orderNumber: "KT-1" },
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.paymentFindFirst.mockResolvedValue(payment);
  mocks.stores.mockResolvedValue([]);
  mocks.memberships.mockResolvedValue([]);
});
describe("customer payment query service", () => {
  it("returns an owned safe status without internal IDs or provider material", async () =>
    expect(
      await getCustomerPaymentStatus("payer", payment.publicReference),
    ).toEqual({
      publicReference: payment.publicReference,
      orderReference: "KT-1",
      amount: "10.00",
      currency: "ZAR",
      provider: "PAYFAST",
      status: "REQUIRES_ACTION",
      updatedAt: "2026-07-17T00:00:00.000Z",
    }));
  it("returns the campaign receipt to its original payer without requiring a courier order", async () => {
    const campaign = { ...payment, provider: "PAYSTACK", subjectType: "MANAGED_MARKETING_REQUEST",
      order: null, managedMarketingRequest: { publicReference: "MM-CAMPAIGN-1", requesterUserId: "payer", storeId: "store-1" } };
    mocks.paymentFindFirst.mockResolvedValue(campaign);
    expect(await getCustomerPaymentStatus("payer", payment.publicReference)).toMatchObject({
      subjectType: "MANAGED_MARKETING_REQUEST", orderReference: "MM-CAMPAIGN-1", provider: "PAYSTACK", amount: "10.00"
    });
    expect(await getCustomerPaymentStatus("other", payment.publicReference)).toBeNull();
  });
  it("returns no visibility when ownership lookup misses", async () => {
    mocks.paymentFindFirst.mockResolvedValueOnce(null);
    expect(
      await getCustomerPaymentStatus("other", payment.publicReference),
    ).toBeNull();
  });
  it("derives an unprepared page amount from authoritative subject evidence", async () => {
    mocks.orderFindFirst.mockResolvedValue({
      id: "order-id",
      orderNumber: "KT-1",
    });
    mocks.paymentFindUnique.mockResolvedValue(null);
    mocks.resolve.mockResolvedValue({ amount: { toString: () => "10.00" } });
    expect(
      await getCustomerPaymentPage(
        { id: "payer", email: "payer@example.test" },
        "KT-1",
      ),
    ).toMatchObject({ amount: "10.00", payment: null });
  });
});

describe("payment page unavailable states", () => {
  it("shows cash-only instructions without preparing online payment", async () => {
    mocks.orderFindFirst.mockResolvedValue({
      id: "order",
      orderNumber: "KT-1",
      cashOnDelivery: {
        policyMode: "FULL_COD",
        cashObligation: new Prisma.Decimal(100),
      },
    });
    mocks.paymentFindUnique.mockResolvedValue(null);
    expect(
      await getCustomerPaymentPage(
        { id: "payer", email: "payer@example.test" },
        "KT-1",
      ),
    ).toMatchObject({ canCheckout: false, amount: "0.00" });
  });
  it("reports a missing card-payment payer email using the canonical error code", async () => {
    mocks.orderFindFirst.mockResolvedValue({ id: "order-id", orderNumber: "KT-1" });
    mocks.paymentFindUnique.mockResolvedValue(null);
    mocks.resolve.mockResolvedValue({ amount: { toString: () => "10.00" } });
    await expect(getCustomerPaymentPage({ id: "payer", email: "invalid" }, "KT-1"))
      .rejects.toMatchObject({ code: "PAYMENT_PAYER_EMAIL_REQUIRED" });
  });
  it("handles a nonpayable order without a server page error", async () => {
    mocks.orderFindFirst.mockResolvedValue({
      id: "order",
      orderNumber: "KT-1",
      priceEstimate: new Prisma.Decimal(100),
    });
    mocks.paymentFindUnique.mockResolvedValue(null);
    mocks.resolve.mockRejectedValue(
      new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "Locked"),
    );
    expect(
      await getCustomerPaymentPage(
        { id: "payer", email: "payer@example.test" },
        "KT-1",
      ),
    ).toMatchObject({ canCheckout: false });
  });
});

describe("multi-store parcel payments", () => {
  const payer = { id: "payer", email: "payer@example.test" };
  beforeEach(() => {
    mocks.orderFindFirst.mockResolvedValue({ id: "order-id", orderNumber: "KT-1", storeId: "store-a" });
    mocks.stores.mockResolvedValue([{ id: "store-a" }, { id: "store-b" }]);
    mocks.paymentFindUnique.mockResolvedValue({ ...payment, provider: "PAYSTACK", id: "payment-id", userId: "other-employee" });
  });
  it("shows the original deadline and expired slot on an already prepared payment", async () => {
    const paymentDueAt = new Date(Date.now() + 3_600_000);
    mocks.orderFindFirst.mockResolvedValue({ id: "order-id", orderNumber: "KT-1", storeId: "store-a",
      status: "PENDING", scheduledFor: new Date(0), paymentDueAt });
    await expect(getCustomerPaymentPage(payer, "KT-1", "store-a")).resolves.toMatchObject({
      paymentDueAtIso: paymentDueAt.toISOString(), collectionNotice: expect.stringContaining("reschedule"),
    });
  });
  it("preserves a historical payment without offering a Paystack retry", async () => {
    mocks.paymentFindUnique.mockResolvedValue({ ...payment, id: "historical", userId: payer.id, status: "FAILED" });
    await expect(getCustomerPaymentPage(payer, "KT-1", "store-a")).resolves.toMatchObject({
      payment: { provider: "PAYFAST", status: "FAILED" }, canCheckout: false,
    });
  });
  it("keeps the authorized store context after payment preparation", async () => {
    await expect(getCustomerPaymentPage(payer, "KT-1", "store-a")).resolves.toMatchObject({
      storeId: "store-a", preparedPaymentId: "payment-id", canCheckout: true,
    });
    await expect(getCustomerPaymentPage(payer, "KT-1")).rejects.toMatchObject({ code: "STORE_CONTEXT_AMBIGUOUS" });
    await expect(getCustomerPaymentPage(payer, "KT-1", "store-b")).rejects.toMatchObject({ code: "PAYMENT_PAYER_NOT_AUTHORIZED" });
  });
  it("recovers the canonical store from a hosted payment callback, not a caller-selected store", async () => {
    mocks.paymentFindFirst.mockResolvedValue({ order: { storeId: "store-a" } });
    await expect(getAuthorizedParcelReturnStoreId("payer", payment.publicReference)).resolves.toBe("store-a");
    expect(mocks.paymentFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ publicReference: payment.publicReference, order: expect.objectContaining({ storeId: { not: null }, OR: expect.any(Array) }) }),
    }));
    mocks.stores.mockResolvedValue([]);
    await expect(getAuthorizedParcelReturnStoreId("payer", payment.publicReference)).rejects.toMatchObject({ code: "PAYMENT_PAYER_NOT_AUTHORIZED" });
    mocks.memberships.mockResolvedValue([{ storeId: "store-a", permissions: ["finance"] }]);
    await expect(getAuthorizedParcelReturnStoreId("payer", payment.publicReference)).resolves.toBe("store-a");
    mocks.memberships.mockResolvedValue([{ storeId: "store-a", permissions: ["orders"] }]);
    await expect(getAuthorizedParcelReturnStoreId("payer", payment.publicReference)).rejects.toMatchObject({ code: "PAYMENT_PAYER_NOT_AUTHORIZED" });
  });
  it("never treats a personal parcel as a selected store's financial operation", async () => {
    mocks.orderFindFirst.mockResolvedValue({ id: "order-id", orderNumber: "KT-1", storeId: null });
    await expect(getCustomerPaymentPage(payer, "KT-1", "store-a")).resolves.toBeNull();
  });
});
