import { describe, expect, it, vi } from "vitest";
import { courierProviderReceipt } from "../utils/courier-provider-receipt";
import { Prisma } from "@prisma/client";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { verifiedCustomerCashInTx, verifiedMarketplaceCustomerCashInTx } from "@/lib/rewards/customer-cash-evidence";

vi.mock("@/lib/rewards/customer-cash-evidence", () => ({
  verifiedCustomerCashInTx: vi.fn(),
  verifiedMarketplaceCustomerCashInTx: vi.fn(),
}));
import { createPromoterQualificationAuthorities } from "@/lib/promoters/qualification-authorities";

describe("canonical KT50 qualification authority", () => {
  it("requires customer ownership, completed delivery, non-QA and ledger payment evidence", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "order", priceEstimate: new Prisma.Decimal(100), payments: [courierProviderReceipt({ orderId: "order", paymentId: "payment", reference: "pay", journalId: "journal", amount: "100" })], statusHistory: [{ createdAt: new Date("2026-12-10") }] });
    const db = { order: { findFirst } } as unknown as Prisma.TransactionClient;
    const result = await createPromoterQualificationAuthorities(db).courierOrder("order", "customer");
    expect(result).toMatchObject({ id: "order", paymentId: "payment", ledgerJournalId: "journal" });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ customerId: "customer", isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] }, payments: { some: expect.objectContaining({ status: "SUCCEEDED", userId: "customer", successLedgerJournalId: { not: null }, totalRefundedAmount: 0, totalRefundReservedAmount: 0 }) } }) }));
    findFirst.mockResolvedValueOnce({ id: "order", payments: [], statusHistory: [] });
    expect(await createPromoterQualificationAuthorities(db).courierOrder("order", "customer")).toBeNull();
  });

  it("rejects later courier completions even when the latest event arrives first", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: "earlier" }]);
    const findFirst = vi.fn().mockResolvedValue({ id: "earlier", priceEstimate: new Prisma.Decimal(100), payments: [courierProviderReceipt({ orderId: "earlier", paymentId: "p", reference: "pay", journalId: "j", amount: "100" })], statusHistory: [{ createdAt: new Date("2026-12-10") }] });
    const db = { order: { findMany, findFirst } } as unknown as Prisma.TransactionClient;
    const authority = createPromoterQualificationAuthorities(db);
    const event = { eventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", subjectId: "customer", id: "later", completedAt: new Date("2026-12-11") };
    expect(await authority.isFirstQualifiedEvent(event)).toBe(false);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { not: "later" }, customerId: "customer", isQaAcceptance: false }) }));
    findFirst.mockResolvedValueOnce(null);
    expect(await authority.isFirstQualifiedEvent(event)).toBe(true);
  });

  it("requires every constituent marketplace order to be delivered and settled", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const db = { marketplaceOrder: { findFirst } } as unknown as Prisma.TransactionClient;
    expect(await createPromoterQualificationAuthorities(db).marketplaceOrder("order", "customer")).toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "CONFIRMED", storeOrders: { some: {}, every: { status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE" } } }) }));
  });

  it("fails closed for a store settlement without canonical earning evidence", async () => {
    const db = { marketplaceSettlementSnapshot: { findFirst: vi.fn().mockResolvedValue({ id: "snapshot", storeEarningReference: "earning", sourcePaymentId: "payment" }) }, storeEarning: { findFirst: vi.fn().mockResolvedValue(null) } } as unknown as Prisma.TransactionClient;
    expect(await createPromoterQualificationAuthorities(db).storeSettlement("order", "store")).toBeNull();
  });
});

it("links business activity to the verified customer profile and checks both channels", async () => {
  const completedAt = new Date("2026-12-11");
  const findProfile = vi.fn().mockResolvedValue({ userId: "customer", createdAt: new Date("2026-12-09") });
  const findOrder = vi.fn().mockResolvedValue({ id: "parcel", priceEstimate: new Prisma.Decimal(100), payments: [courierProviderReceipt({ orderId: "parcel", paymentId: "payment", reference: "pay", journalId: "journal", amount: "100" })], statusHistory: [{ createdAt: completedAt }] });
  const findMarket = vi.fn().mockResolvedValue([]);
  const db = { customerProfile: { findFirst: findProfile }, order: { findFirst: findOrder, findMany: vi.fn().mockResolvedValue([]) }, marketplaceOrder: { findMany: findMarket } } as unknown as Prisma.TransactionClient;
  const authority = createPromoterQualificationAuthorities(db);
  expect(await authority.businessOrder("parcel", "business", "COURIER")).toMatchObject({ id: "parcel", paymentId: "payment" });
  expect(findProfile).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "business", businessName: { not: null }, user: expect.objectContaining({ status: "ACTIVE", emailVerifiedAt: { not: null } }) }) }));
  expect(findOrder).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ customerId: "customer" }) }));
  expect(await authority.isFirstQualifiedEvent({ eventType: "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER", subjectId: "business", id: "parcel", completedAt })).toBe(true);
  expect(findMarket).toHaveBeenCalledOnce();
  findProfile.mockResolvedValue(null);
  expect(await authority.businessOrder("parcel", "business", "COURIER")).toBeNull();
});


describe("KT50 qualifying COD evidence", () => {
  const decimal = (n: number) => new Prisma.Decimal(n);
  const deliveredAt = new Date("2026-12-10"), reconciledAt = new Date("2026-12-12");
  const payment = courierProviderReceipt({ orderId: "order", paymentId: "payment", reference: "pay", journalId: "journal", amount: "50" });
  const cash = { status: "COLLECTED", reconciledAt: null, digitalRequired: decimal(50), cashObligation: decimal(50) };
  const parent = { id: "market", paymentId: payment.id, grandTotal: decimal(100), digitalRequired: decimal(50), cashRequired: decimal(50), payment: { ...payment, orderId: null, subjectType: "MARKETPLACE_CHECKOUT", marketplaceOrderId: "market", marketplaceCheckoutId: "checkout" }, checkout: { id: "checkout", publicReference: "checkout-ref", customerUserId: "customer", isQaAcceptance: false }, storeOrders: [{ id: "group" }] };

  it("waits for exact courier custody and bank receipts and records the later settlement date", async () => {
    const order = { id: "order", priceEstimate: decimal(100), payments: [payment], cashOnDelivery: cash, statusHistory: [{ createdAt: deliveredAt }] };
    const findFirst = vi.fn().mockResolvedValue(order);
    const db = { order: { findFirst } } as unknown as Prisma.TransactionClient;
    const authority = createPromoterQualificationAuthorities(db);
    expect(await authority.courierOrder("order", "customer")).toBeNull();
    findFirst.mockResolvedValue({ ...order, cashOnDelivery: { ...cash, status: "RECONCILED", reconciledAt } });
    vi.mocked(verifiedCustomerCashInTx).mockRejectedValueOnce(new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "invalid journal"));
    expect(await authority.courierOrder("order", "customer")).toBeNull();
    vi.mocked(verifiedCustomerCashInTx).mockRejectedValueOnce(new Error("database connection lost"));
    await expect(authority.courierOrder("order", "customer")).rejects.toThrow("database connection lost");
    vi.mocked(verifiedCustomerCashInTx).mockResolvedValueOnce({ complete: true, amount: decimal(50), updatedAt: reconciledAt });
    expect(await authority.courierOrder("order", "customer")).toMatchObject({ completedAt: reconciledAt, paymentId: payment.id });
    expect(verifiedCustomerCashInTx).toHaveBeenLastCalledWith(db, expect.objectContaining({ orderId: "order", payment, authoritativeTotal: decimal(100), cashRequired: decimal(50) }));
  });

  it("admits marketplace COD only for the verified single-group settled purchase", async () => {
    const findFirst = vi.fn().mockResolvedValue(parent);
    const findMany = vi.fn().mockResolvedValue([{ marketplaceStoreOrderId: "group", settledAt: reconciledAt }]);
    const db = { marketplaceOrder: { findFirst }, marketplaceSettlementSnapshot: { findMany } } as unknown as Prisma.TransactionClient;
    const authority = createPromoterQualificationAuthorities(db);
    vi.mocked(verifiedMarketplaceCustomerCashInTx).mockResolvedValueOnce(null);
    expect(await authority.marketplaceOrder("market", "customer")).toBeNull();
    vi.mocked(verifiedMarketplaceCustomerCashInTx).mockResolvedValueOnce({ complete: true, amount: decimal(50), updatedAt: reconciledAt });
    expect(await authority.marketplaceOrder("market", "customer")).toMatchObject({ id: "market", paymentId: payment.id, completedAt: reconciledAt });
    findFirst.mockResolvedValue({ ...parent, storeOrders: [{ id: "group" }, { id: "other" }] });
    expect(await authority.marketplaceOrder("market", "customer")).toBeNull();
  });

  it("requires the vendor group's original COD settlement, even when the buyer is a guest", async () => {
    const snapshot = { id: "snapshot", marketplaceStoreOrderId: "group", sourcePaymentId: payment.id, storeEarningReference: "earning", settledAt: reconciledAt, marketplaceStoreOrder: { marketplaceOrder: parent } };
    const findFirst = vi.fn().mockResolvedValue(snapshot);
    const db = { marketplaceSettlementSnapshot: { findFirst }, storeEarning: { findFirst: vi.fn().mockResolvedValue({ id: "earning", amount: decimal(80), accrualLedgerJournalId: "earning-journal" }) } } as unknown as Prisma.TransactionClient;
    const authority = createPromoterQualificationAuthorities(db);
    vi.mocked(verifiedMarketplaceCustomerCashInTx).mockResolvedValueOnce(null);
    expect(await authority.storeSettlement("group", "store")).toBeNull();
    vi.mocked(verifiedMarketplaceCustomerCashInTx).mockResolvedValueOnce({ complete: true, amount: decimal(50), updatedAt: reconciledAt });
    expect(await authority.storeSettlement("group", "store")).toMatchObject({ id: "group", paymentId: payment.id, completedAt: reconciledAt });
    findFirst.mockResolvedValue({ ...snapshot, sourcePaymentId: "different-payment" });
    expect(await authority.storeSettlement("group", "store")).toBeNull();
  });
});


it("does not qualify unrelated or underfunded digital parcels for KT50", async () => {
  const payment = courierProviderReceipt({ orderId: "order", paymentId: "payment", reference: "pay", journalId: "journal", amount: "100" });
  const order = { id: "order", orderNumber: "KT-1", priceEstimate: new Prisma.Decimal(101), payments: [payment], statusHistory: [{ createdAt: new Date() }] };
  const db = { order: { findFirst: vi.fn().mockResolvedValue(order) } } as unknown as Prisma.TransactionClient;
  const authority = createPromoterQualificationAuthorities(db);
  expect(await authority.courierOrder("order", "customer")).toBeNull();
  order.priceEstimate = new Prisma.Decimal(100);
  payment.successLedgerJournal.correlationId = "other-payment";
  expect(await authority.courierOrder("order", "customer")).toBeNull();
  payment.successLedgerJournal.correlationId = "pay";
  expect(await authority.courierOrder("order", "customer")).toMatchObject({ paymentId: "payment" });
});
