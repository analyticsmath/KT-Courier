import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
const f = vi.hoisted(() => ({ db: { $transaction: vi.fn(), $queryRaw: vi.fn(), marketplaceStoreOrder: { findUnique: vi.fn(), count: vi.fn() }, order: { findUnique: vi.fn(), create: vi.fn() }, pricingQuote: { findUnique: vi.fn() }, address: { create: vi.fn() }, payment: { findUnique: vi.fn() }, cashOnDelivery: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() } } }));
vi.mock("@/lib/db/prisma", () => ({ prisma: f.db }));
import { createMarketplaceCourierOrderFromFrozenEvidence } from "@/lib/services/marketplace-courier-order.service";
const d = (v: string) => new Prisma.Decimal(v);
const plan = { version: "marketplace-payment-v1", mode: "DEPOSIT_PLUS_COD", authoritativeTotal: "200.00", digitalRequired: "100.00", cashRequired: "100.00", policyId: "policy", policyVersion: 1, policyEvidence: {} };
const order = () => ({ id: "store-order", publicReference: "MSO-1", storeId: "store-1", marketplaceOrderId: "mpo-1", status: "SETTLED", groupTotal: d("200.00"), acceptanceStatus: "ACCEPTED", resolutionStatus: "CLEAR", financialResolutionStatus: "UNCHANGED", cancellationRequests: [], preparationStatus: "NOT_STARTED", deliveryBridge: { courierOrderId: null }, marketplaceOrder: { id: "mpo-1", digitalRequired: d("100.00"), paymentId: "payment-1", customerUserId: null, checkout: { id: "checkout-1", addressSnapshot: { recipientName: "Customer", line1: "1 Delivery St", city: "City", province: "Gauteng", postalCode: "2000", country: "ZA" }, contactSnapshot: { email: "customer@example.test", phone: "0711234567" } } }, checkoutStoreGroup: { fulfilmentMode: "COURIER_DELIVERY", deliveryQuoteReference: "quote-1", deliveryQuoteVersion: "phase6:quote-1", pickupLocationReference: "pickup-1", deliveryFee: d("20.00"), paymentPlan: plan, store: { defaultPickupAddress: { line1: "2 Store St", city: "City", province: "Gauteng", country: "ZA" } } } });
const payment = () => ({ id: "payment-1", subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: "checkout-1", marketplaceOrderId: "mpo-1", status: "SUCCEEDED", currency: "ZAR", amount: d("100.00"), successWebhookEventId: "verified-1", successfulAttempt: { status: "SUCCEEDED" }, successWebhookEvent: { processingStatus: "APPLIED", signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true }, successLedgerJournal: { type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", totalDebits: d("100.00"), totalCredits: d("100.00"), entries: [{ direction: "DEBIT", amount: d("100.00"), account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } }, { direction: "CREDIT", amount: d("100.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } }] } });
beforeEach(() => { vi.resetAllMocks(); f.db.$transaction.mockImplementation(work => work(f.db)); f.db.$queryRaw.mockResolvedValue([{ id: "store-order" }]); f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(order()); f.db.marketplaceStoreOrder.count.mockResolvedValue(1); f.db.order.findUnique.mockResolvedValue(null); f.db.order.create.mockImplementation(async ({ data }) => ({ ...data, id: "courier-1" })); f.db.address.create.mockResolvedValue({ id: "address-1" }); f.db.pricingQuote.findUnique.mockResolvedValue({ id: "quote-1", storeId: "store-1", currency: "ZAR", calculationVersion: "phase6", deliveryType: null }); f.db.payment.findUnique.mockResolvedValue(payment()); f.db.cashOnDelivery.create.mockImplementation(async ({ data }) => ({ ...data, id: "cod-1", cashObligation: d("100.00") })); f.db.cashOnDelivery.findUnique.mockResolvedValue({ id: "cod-1", policyMode: "DEPOSIT_PLUS_COD", status: "PENDING", digitalRequired: d("100.00"), digitalPaid: d("0.00") }); f.db.cashOnDelivery.update.mockImplementation(async ({ data }) => data); });
const create = () => createMarketplaceCourierOrderFromFrozenEvidence({ storeOrderReference: "MSO-1", deliveryQuoteReference: "quote-1", deliveryQuoteVersion: "phase6:quote-1", operationId: "create-cod-courier-1" });
describe("marketplace courier bridge cash source", () => {
  it("creates full-value cash obligation and activates it from the real verified digital deposit", async () => { await expect(create()).resolves.toMatchObject({ courierOrderId: "courier-1", replayed: false }); expect(f.db.order.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ priceEstimate: d("20.00"), recipientEmail: "customer@example.test", pricingSnapshot: expect.objectContaining({ prepaidMarketplacePayment: false, marketplacePaymentPlan: plan }) }) })); expect(f.db.cashOnDelivery.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ authoritativePayable: d("200.00"), digitalRequired: d("100.00"), digitalPaid: d("0.00"), cashObligation: d("100.00"), paymentId: "payment-1" }) })); expect(f.db.cashOnDelivery.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "READY_FOR_COLLECTION", digitalPaid: d("100.00"), paymentId: "payment-1" }) })); });
  it("leaves digital-only multi-store courier orders prepaid against the parent total, with no cash obligation", async () => { const o = order(); o.groupTotal = d("50.00"); o.checkoutStoreGroup.paymentPlan = { ...plan, mode: "DIGITAL_ONLY", authoritativeTotal: "50.00", digitalRequired: "50.00", cashRequired: "0.00" }; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).resolves.toMatchObject({ courierOrderId: "courier-1" }); expect(f.db.cashOnDelivery.create).not.toHaveBeenCalled(); expect(f.db.order.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ pricingSnapshot: expect.objectContaining({ prepaidMarketplacePayment: true }) }) })); });
  it("rejects another payment's equal-sized deposit without creating courier or cash records", async () => { const paid = payment(); paid.marketplaceCheckoutId = "another-checkout"; f.db.payment.findUnique.mockResolvedValue(paid); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_PAYMENT_INVALID" }); expect(f.db.order.create).not.toHaveBeenCalled(); expect(f.db.cashOnDelivery.create).not.toHaveBeenCalled(); });
  it("rejects multi-store COD at the final bridge boundary", async () => { f.db.marketplaceStoreOrder.count.mockResolvedValue(2); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_PAYMENT_INVALID" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when store order is not SETTLED", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; o.status = "PENDING_SETTLEMENT"; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_ORDER_INELIGIBLE" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when an open cancellation request exists", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; o.cancellationRequests = [{ id: "cr-1", status: "REQUESTED" }] as never; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_ORDER_INELIGIBLE" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when financial resolution status requires reconciliation", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; o.financialResolutionStatus = "RECONCILIATION_REQUIRED"; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_ORDER_INELIGIBLE" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when prepaid payment is missing or unverified", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); f.db.payment.findUnique.mockResolvedValue(null); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_PAYMENT_INVALID" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("retries a concurrent serializable conflict and replays the single committed courier bridge", async () => {
    let committedBridge: { courierOrderId: string; courierOrderReference: string } | null = null;
    let transactionCount = 0;
    let releaseWinner = () => {};
    const winnerCommitted = new Promise<void>((resolve) => { releaseWinner = resolve; });

    f.db.marketplaceStoreOrder.findUnique.mockImplementation(async () => ({
      ...order(),
      deliveryBridge: committedBridge ?? { courierOrderId: null, courierOrderReference: null },
    }));
    f.db.$transaction.mockImplementation(async (work, options) => {
      const attempt = ++transactionCount;
      const result = await work(f.db);
      expect(options).toMatchObject({ isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

      if (attempt === 1) {
        await winnerCommitted;
        throw { code: "P2034" };
      }
      if (attempt === 2) {
        committedBridge = { courierOrderId: result.courierOrderId, courierOrderReference: result.courierOrderReference };
        releaseWinner();
      }
      return result;
    });

    const results = await Promise.all([create(), create()]);

    expect(transactionCount).toBe(3);
    expect(f.db.order.create).toHaveBeenCalledTimes(2); // One losing transaction rolled back; one committed.
    expect(results.filter((result) => result.replayed)).toHaveLength(1);
    expect(results.every((result) => result.courierOrderId === committedBridge?.courierOrderId && result.courierOrderReference === committedBridge?.courierOrderReference)).toBe(true);
  });
});
