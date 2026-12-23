import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { OrderStatus } from "@/types/db";

const mocks = vi.hoisted(() => ({
  quote: vi.fn(),
  policy: vi.fn(),
  cash: vi.fn(),
  confirmed: vi.fn(),
  bookingPending: vi.fn(),
  accepted: vi.fn(),
  storeAccess: vi.fn(),
  prepareHandling: vi.fn(),
  persistHandling: vi.fn(),
}));
vi.mock("@/lib/services/parcel-handling.service", () => ({ prepareParcelHandlingDeclaration: mocks.prepareHandling, persistParcelHandlingDeclaration: mocks.persistHandling }));
vi.mock("@/lib/services/pricing-quote.service", () => ({
  ownedActiveQuoteForOrder: mocks.quote,
}));
vi.mock("@/lib/payments/payment-policy.service", async (original) => ({
  ...(await original()),
  resolvePaymentBreakdown: mocks.policy,
}));
vi.mock("@/lib/services/cash-on-delivery.service", () => ({
  createCashOnDeliveryObligationWithinTransaction: mocks.cash,
}));
vi.mock("@/lib/services/notification-events.service", () => ({
  appendOrderConfirmedInTx: mocks.confirmed,
  appendCourierBookingPendingPaymentInTx: mocks.bookingPending,
  appendCourierOrderAcceptedInTx: mocks.accepted,
}));
vi.mock("@/lib/client-platform/store-access", () => ({
  storeAccess: mocks.storeAccess,
}));
vi.mock("@/lib/utils/order-number", () => ({
  generateOrderNumber: () => "KT-TEST-BOOKING",
}));
vi.mock("@/lib/pricing/input-hash", () => ({
  hashPricingInput: () => "test-quote-hash",
  pricingInputSnapshot: () => ({}),
}));
vi.mock("@/lib/dto/order.dto", () => ({
  toOrderDetailDto: (row: unknown) => row,
}));
import { createOrder } from "@/lib/services/orders.service";

const customer = {
  id: "customer-1", role: "CUSTOMER", email: "customer@example.test", status: "ACTIVE",
};
const business = {
  id: "store-owner-1", role: "STORE", email: "merchant@example.test", status: "ACTIVE",
};
const input = {
  pricingQuoteId: "quote-1",
  deliveryType: "PARCEL_DOCUMENT",
  pickupAddress: {
    line1: "Collection street", city: "Johannesburg", province: "Gauteng",
  },
  dropoffAddress: {
    line1: "Destination street", city: "Pretoria", province: "Gauteng",
  },
  recipientName: "Test recipient",
  recipientPhone: "+27110000001",
  recipientEmail: "recipient@example.test",
  parcelCount: 1,
};
const quoted = {
  id: "quote-1",
  ruleSnapshot: { serviceKey: "CLIENT_STANDARD", configurationId: "service-1", version: 3 },
  inputSnapshot: {},
  regionSnapshot: {},
  taxSnapshot: {},
  metadata: null,
  currency: "ZAR",
  destinationRegionId: "gauteng-1",
  originRegionId: "gauteng-1",
  total: new Prisma.Decimal("170.00"),
  subtotal: new Prisma.Decimal("170.00"),
  taxAmount: new Prisma.Decimal("0.00"),
  taxRate: new Prisma.Decimal("0.00"),
  lineItems: [],
  calculationVersion: "client-delivery-v1",
  distanceMeters: 1234,
  durationSeconds: 600,
  routeProvider: "TEST",
  createdAt: new Date("2026-11-12T00:00:00Z"),
};
function transaction() {
  const tx = {
    $executeRaw: vi.fn(),
    deliveryServiceDefinition: { findFirst: vi.fn().mockResolvedValue({ pricingPolicy: { active: true, stableKey: "CLIENT_STANDARD" } }) },
    businessModule: { findFirst: vi.fn().mockResolvedValue(null) },
    address: { create: vi.fn().mockResolvedValueOnce({ id: "pickup-1" }).mockResolvedValueOnce({ id: "dropoff-1" }) },
    order: { create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "order-1", ...data })) },
    orderStatusHistory: { create: vi.fn().mockResolvedValue({}) },
  };
  return tx;
}
function cashPolicy(mode: "FULL_COD" | "DEPOSIT_PLUS_COD") {
  return {
    mode,
    policyId: "approved-1",
    policyVersion: 1,
    authoritativeTotal: "170.00",
    digitalRequired: mode === "FULL_COD" ? "0.00" : "85.00",
    cashRequired: mode === "FULL_COD" ? "170.00" : "85.00",
    policyEvidence: { approved: true },
  };
}

describe("source-bound direct parcel booking status in the same transaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.quote.mockResolvedValue(quoted);
    mocks.prepareHandling.mockReset().mockResolvedValue(null);
    mocks.persistHandling.mockResolvedValue({});
    mocks.storeAccess.mockResolvedValue({ store: { id: "store-1" } });
    mocks.cash.mockResolvedValue({});
    mocks.confirmed.mockResolvedValue({});
  });

  it.each([
    null,
    { pricingPolicy: { stableKey: "CLIENT_STANDARD", active: false } },
    { pricingPolicy: { stableKey: "CLIENT_STANDARD", active: true, businessModuleId: "new-scope" } },
  ])("rejects retired, disabled or remapped services before unscheduled booking (%j)", async current => {
    const tx = transaction();
    tx.deliveryServiceDefinition.findFirst.mockResolvedValue(current);
    await expect(createOrder(customer as never, input as never, false, tx as never)).rejects.toMatchObject({ code: "DELIVERY_SERVICE_CHANGED" });
    expect(tx.deliveryServiceDefinition.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "service-1", stableKey: "CLIENT_STANDARD", versionNumber: 3, status: "ACTIVE" }),
    }));
    expect(tx.address.create).not.toHaveBeenCalled();
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it("rechecks courier eligibility on a previously mapped module", async () => {
    const tx = transaction();
    const businessModuleId = "module";
    mocks.quote.mockResolvedValueOnce({ ...quoted, ruleSnapshot: { ...quoted.ruleSnapshot, businessModuleId } });
    tx.deliveryServiceDefinition.findFirst.mockResolvedValue({ pricingPolicy: { stableKey: "CLIENT_STANDARD", active: true, businessModuleId } });
    await expect(createOrder(customer as never, input as never, false, tx as never)).rejects.toMatchObject({ code: "BUSINESS_MODULE_UNAVAILABLE" });
    expect(tx.businessModule.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: businessModuleId, enabled: true, publicEnabled: true, archivedAt: null, kind: { in: ["COURIER", "HYBRID"] } }),
    }));
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it("requires a new customer choice if full payment was restricted after showing the quote", async () => {
    const tx = transaction();
    const businessModuleId = "module";
    mocks.quote.mockResolvedValueOnce({ ...quoted, ruleSnapshot: { ...quoted.ruleSnapshot, businessModuleId } });
    tx.deliveryServiceDefinition.findFirst.mockResolvedValue({ pricingPolicy: { stableKey: "CLIENT_STANDARD", active: true, businessModuleId } });
    tx.businessModule.findFirst.mockResolvedValue({ id: businessModuleId });
    mocks.policy.mockResolvedValueOnce({ ...cashPolicy("DEPOSIT_PLUS_COD"), policyEvidence: { payInFullWhenCashEligible: false } });
    await expect(createOrder(customer as never, { ...input, paymentMethod: "DIGITAL_ONLY" } as never, false, tx as never))
      .rejects.toMatchObject({ code: "PAYMENT_METHOD_NOT_ALLOWED" });
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(tx.address.create).not.toHaveBeenCalled();
    expect(mocks.cash).not.toHaveBeenCalled();
  });

  it("rejects a missing effective package declaration before creating any order", async () => {
    mocks.prepareHandling.mockRejectedValueOnce(Object.assign(new Error("Review current policy"), { code: "PARCEL_HANDLING_POLICY_CHANGED" }));
    const tx = transaction();
    await expect(createOrder(customer as never, input as never, false, tx as never)).rejects.toMatchObject({ code: "PARCEL_HANDLING_POLICY_CHANGED" });
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(mocks.persistHandling).not.toHaveBeenCalled();
  });

  it("records the accepted handling snapshot with the canonical order in its own booking transaction", async () => {
    const tx = transaction();
    const submitted = { policyVersion: 1, classification: "Documents", fragile: false, highValue: false, packagingConfirmed: true, insuranceRequested: false };
    const prepared = { policyVersionId: "approved-policy", classification: "Documents", policySnapshot: { versionNumber: 1 } };
    mocks.prepareHandling.mockResolvedValueOnce(prepared);
    await createOrder(customer as never, { ...input, handlingDeclaration: submitted } as never, false, tx as never);
    expect(mocks.prepareHandling).toHaveBeenCalledWith(tx, submitted);
    expect(mocks.persistHandling).toHaveBeenCalledWith(tx, prepared, "order-1", customer.id);
    expect(mocks.persistHandling.mock.invocationCallOrder[0]).toBeGreaterThan(tx.order.create.mock.invocationCallOrder[0]);
  });

  it("rejects new FULL_COD requests under the retired full-cash policy for both customers and stores", async () => {
    mocks.policy.mockResolvedValue(cashPolicy("FULL_COD"));
    const tx = transaction();
    await expect(createOrder(customer as never, { ...input, paymentMethod: "FULL_COD" } as never, false, tx as never))
      .rejects.toMatchObject({ code: "PAYMENT_METHOD_NOT_ALLOWED" });
    await expect(createOrder(business as never, { ...input, paymentMethod: "FULL_COD" } as never, true, tx as never))
      .rejects.toMatchObject({ code: "PAYMENT_METHOD_NOT_ALLOWED" });
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(mocks.cash).not.toHaveBeenCalled();
    expect(mocks.confirmed).not.toHaveBeenCalled();
  });

  it("does not confirm unpaid online or deposit-only bookings", async () => {
    for (const method of ["DIGITAL_ONLY", "DEPOSIT_PLUS_COD"] as const) {
      mocks.policy.mockResolvedValue(cashPolicy("DEPOSIT_PLUS_COD"));
      const tx = transaction();
      const order = await createOrder(customer as never, { ...input, paymentMethod: method } as never, false, tx as never);
      expect(order).toMatchObject({ status: OrderStatus.PENDING });
      expect(tx.order.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          status: OrderStatus.PENDING,
          paymentDueAt: expect.any(Date),
        }),
      }));
      expect(tx.orderStatusHistory.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: OrderStatus.PENDING }) }));
      expect(mocks.confirmed).not.toHaveBeenCalled();
      expect(mocks.bookingPending).toHaveBeenCalledOnce();
      if (method === "DIGITAL_ONLY") expect(mocks.cash).not.toHaveBeenCalled();
      else expect(mocks.cash).toHaveBeenCalledWith(tx, expect.objectContaining({ policyMode: "DEPOSIT_PLUS_COD", digitalRequired: "85.00" }));
      mocks.cash.mockClear();
      mocks.bookingPending.mockClear();
    }
  });

  it("rejects a mismatched cash selection before creating an order", async () => {
    mocks.policy.mockResolvedValue(cashPolicy("DEPOSIT_PLUS_COD"));
    const tx = transaction();
    await expect(createOrder(customer as never, { ...input, paymentMethod: "FULL_COD" } as never, false, tx as never))
      .rejects.toMatchObject({ code: "PAYMENT_METHOD_NOT_ALLOWED" });
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(mocks.cash).not.toHaveBeenCalled();
  });
});
