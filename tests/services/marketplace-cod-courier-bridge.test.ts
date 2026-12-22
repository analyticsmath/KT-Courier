import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
const f = vi.hoisted(() => ({ db: { $transaction: vi.fn(), $queryRaw: vi.fn(), marketplaceStoreOrder: { findUnique: vi.fn(), count: vi.fn() }, order: { findUnique: vi.fn(), create: vi.fn() }, pricingQuote: { findUnique: vi.fn() }, deliveryServiceDefinition: { findUnique: vi.fn() }, address: { create: vi.fn() }, payment: { findUnique: vi.fn() }, cashOnDelivery: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() } } }));
vi.mock("@/lib/db/prisma", () => ({ prisma: f.db }));
import { marketplaceCourierInputSnapshot } from "@/lib/marketplace-checkout/frozen-courier-addresses";
import { hashPricingInput, pricingInputSnapshot } from "@/lib/pricing/input-hash";
import { createMarketplaceCourierOrderFromFrozenEvidence } from "@/lib/services/marketplace-courier-order.service";
const d = (v: string) => new Prisma.Decimal(v);
const plan = { version: "marketplace-payment-v1", mode: "DEPOSIT_PLUS_COD", authoritativeTotal: "200.00", digitalRequired: "100.00", cashRequired: "100.00", policyId: "policy", policyVersion: 1, policyEvidence: {} };
const pickup = { id: "pickup-1", storeId: "store-1", type: "PICKUP", line1: "2 Store St", suburb: "Sandton", city: "City", province: "Gauteng", postalCode: "2196", country: "ZA", latitude: -26.1, longitude: 28.05, accessNotes: "Use loading entrance" };
const dropoff = { line1: "1 Delivery St", suburb: "Parkview", city: "City", province: "Gauteng", postalCode: "2000", country: "ZA", latitude: -26.2, longitude: 28.1, accessNotes: "Ring bell" };
const quoteInput = { deliveryType: "PARCEL_DOCUMENT" as const, pickupAddress: pickup, dropoffAddress: dropoff };
function quote(snapshot: unknown = marketplaceCourierInputSnapshot(quoteInput), overrides = {}) {
  return { id: "quote-1", storeId: "store-1", currency: "ZAR", calculationVersion: "phase6", deliveryType: "PARCEL_DOCUMENT", total: d("20.00"), inputHash: hashPricingInput(snapshot), inputSnapshot: snapshot, ...overrides };
}
const order = () => ({ id: "store-order", publicReference: "MSO-1", storeId: "store-1", marketplaceOrderId: "mpo-1", status: "SETTLED", groupTotal: d("200.00"), acceptanceStatus: "ACCEPTED", resolutionStatus: "CLEAR", financialResolutionStatus: "UNCHANGED", cancellationRequests: [], preparationStatus: "NOT_STARTED", deliveryBridge: { courierOrderId: null }, marketplaceOrder: { id: "mpo-1", checkoutId: "checkout-1", digitalRequired: d("100.00"), paymentId: "payment-1", customerUserId: null, checkout: { id: "checkout-1", addressSnapshot: { ...dropoff, recipientName: "Customer", protectedCoordinates: { latitude: dropoff.latitude, longitude: dropoff.longitude } }, contactSnapshot: { email: "customer@example.test", phone: "0711234567" } } }, checkoutStoreGroup: { fulfilmentMode: "COURIER_DELIVERY", deliveryQuoteReference: "quote-1", deliveryQuoteVersion: "phase6:quote-1", pickupLocationReference: "pickup-1", deliveryFee: d("20.00"), paymentPlan: plan, store: { defaultPickupAddress: pickup, savedAddresses: [pickup] } } });
const payment = () => ({ id: "payment-1", publicReference: "PAY-MARKETPLACE-1", provider: "PAYSTACK", successLedgerJournalId: "provider-receipt", subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: "checkout-1", marketplaceOrderId: "mpo-1", status: "SUCCEEDED", currency: "ZAR", amount: d("100.00"), successWebhookEventId: "verified-1", successfulAttemptId: "attempt", successfulAttempt: { id: "attempt", paymentId: "payment-1", status: "SUCCEEDED", provider: "PAYSTACK", providerEnvironment: "SANDBOX", merchantReference: "merchant", currency: "ZAR", amount: d("100.00") }, successWebhookEvent: { id: "verified-1", paymentId: "payment-1", attemptId: "attempt", ledgerJournalId: "provider-receipt", provider: "PAYSTACK", environment: "SANDBOX", merchantReference: "merchant", normalizedStatus: "COMPLETE", sourceAddressVerified: true, processingStatus: "APPLIED", signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true }, successLedgerJournal: { id: "provider-receipt", correlationId: "PAY-MARKETPLACE-1", reversalOfJournalId: null, reversalJournal: null, type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", totalDebits: d("100.00"), totalCredits: d("100.00"), entries: [{ direction: "DEBIT", amount: d("100.00"), account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } }, { direction: "CREDIT", amount: d("100.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } }] } });
beforeEach(() => { vi.resetAllMocks(); f.db.$transaction.mockImplementation(work => work(f.db)); f.db.$queryRaw.mockResolvedValue([{ id: "store-order" }]); f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(order()); f.db.marketplaceStoreOrder.count.mockResolvedValue(1); f.db.order.findUnique.mockImplementation(async ({ where }) => where.id === "courier-1" ? { source: "STORE", storeId: "store-1", pricingSnapshot: { marketplaceStoreOrderReference: "MSO-1" }, isQaAcceptance: false } : null); f.db.order.create.mockImplementation(async ({ data }) => ({ ...data, id: "courier-1" })); f.db.address.create.mockResolvedValue({ id: "address-1" }); f.db.pricingQuote.findUnique.mockResolvedValue(quote()); f.db.payment.findUnique.mockResolvedValue(payment()); f.db.cashOnDelivery.create.mockImplementation(async ({ data }) => ({ ...data, id: "cod-1", cashObligation: d("100.00") })); f.db.cashOnDelivery.findUnique.mockResolvedValue({ id: "cod-1", policyMode: "DEPOSIT_PLUS_COD", status: "PENDING", paymentId: "payment-1", authoritativePayable: d("200.00"), digitalRequired: d("100.00"), digitalPaid: d("0.00") }); f.db.cashOnDelivery.update.mockImplementation(async ({ data }) => data); });
const create = (version = "phase6:quote-1") => createMarketplaceCourierOrderFromFrozenEvidence({ storeOrderReference: "MSO-1", deliveryQuoteReference: "quote-1", deliveryQuoteVersion: version, operationId: "create-cod-courier-1" });
describe("marketplace courier bridge cash source", () => {
  it("creates full-value cash obligation and activates it from the real verified digital deposit", async () => { await expect(create()).resolves.toMatchObject({ courierOrderId: "courier-1", replayed: false }); expect(f.db.order.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ priceEstimate: d("20.00"), recipientEmail: "customer@example.test", pricingSnapshot: expect.objectContaining({ prepaidMarketplacePayment: false, marketplacePaymentPlan: plan }) }) })); expect(f.db.cashOnDelivery.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ authoritativePayable: d("200.00"), digitalRequired: d("100.00"), digitalPaid: d("0.00"), cashObligation: d("100.00"), paymentId: "payment-1" }) })); expect(f.db.cashOnDelivery.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "READY_FOR_COLLECTION", digitalPaid: d("100.00"), paymentId: "payment-1" }) })); });
  it("leaves digital-only multi-store courier orders prepaid against the parent total, with no cash obligation", async () => { const o = order(); o.groupTotal = d("50.00"); o.checkoutStoreGroup.paymentPlan = { ...plan, mode: "DIGITAL_ONLY", authoritativeTotal: "50.00", digitalRequired: "50.00", cashRequired: "0.00" }; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).resolves.toMatchObject({ courierOrderId: "courier-1" }); expect(f.db.cashOnDelivery.create).not.toHaveBeenCalled(); expect(f.db.order.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ pricingSnapshot: expect.objectContaining({ prepaidMarketplacePayment: true }) }) })); });
  it("rejects another payment's equal-sized deposit without creating courier or cash records", async () => { const paid = payment(); paid.marketplaceCheckoutId = "another-checkout"; f.db.payment.findUnique.mockResolvedValue(paid); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_PAYMENT_INVALID" }); expect(f.db.order.create).not.toHaveBeenCalled(); expect(f.db.cashOnDelivery.create).not.toHaveBeenCalled(); });
  it("rejects multi-store COD at the final bridge boundary", async () => { f.db.marketplaceStoreOrder.count.mockResolvedValue(2); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_PAYMENT_INVALID" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when store order is not SETTLED", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; o.status = "PENDING_SETTLEMENT"; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_ORDER_INELIGIBLE" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when an open cancellation request exists", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; o.cancellationRequests = [{ id: "cr-1", status: "REQUESTED" }] as never; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_ORDER_INELIGIBLE" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when financial resolution status requires reconciliation", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; o.financialResolutionStatus = "RECONCILIATION_REQUIRED"; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_ORDER_INELIGIBLE" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("rejects prepaid courier order creation when prepaid payment is missing or unverified", async () => { const o = order(); o.checkoutStoreGroup.paymentPlan = null as never; f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o); f.db.payment.findUnique.mockResolvedValue(null); await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_PAYMENT_INVALID" }); expect(f.db.order.create).not.toHaveBeenCalled(); });
  it("dispatches to the exact provider-verified quoted address even after the store changes its default", async () => {
    const o = order();
    o.checkoutStoreGroup.store = { defaultPickupAddress: { ...pickup, line1: "99 New Address", latitude: -26.3 }, savedAddresses: [] };
    f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o);
    await expect(create()).resolves.toMatchObject({ courierOrderId: "courier-1" });
    expect(f.db.address.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "PICKUP", line1: pickup.line1, suburb: pickup.suburb, latitude: pickup.latitude, longitude: pickup.longitude, accessNotes: pickup.accessNotes }) });
    expect(f.db.address.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "DROPOFF", suburb: dropoff.suburb, accessNotes: dropoff.accessNotes }) });
  });
  it("recovers a historical quote from a matching owned saved address, not an unrelated default", async () => {
    const o = order();
    o.checkoutStoreGroup.store.defaultPickupAddress = { ...pickup, id: "new-address", line1: "99 New Address" };
    f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o);
    f.db.pricingQuote.findUnique.mockResolvedValue(quote(pricingInputSnapshot(quoteInput)));
    await expect(create()).resolves.toMatchObject({ courierOrderId: "courier-1" });
    expect(f.db.address.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "PICKUP", line1: pickup.line1, suburb: pickup.suburb }) });
  });
  it("requires reconciliation when historical evidence no longer identifies the owned pickup", async () => {
    const o = order();
    o.checkoutStoreGroup.store = { defaultPickupAddress: { ...pickup, line1: "99 New Address" }, savedAddresses: [] };
    f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o);
    f.db.pricingQuote.findUnique.mockResolvedValue(quote(pricingInputSnapshot(quoteInput)));
    await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_FROZEN_EVIDENCE_INVALID" });
    expect(f.db.address.create).not.toHaveBeenCalled();
  });
  it("rejects modified frozen coordinates without creating addresses", async () => {
    const q = quote();
    q.inputHash = "modified";
    f.db.pricingQuote.findUnique.mockResolvedValue(q);
    await expect(create()).rejects.toMatchObject({ code: "MARKETPLACE_COURIER_FROZEN_EVIDENCE_INVALID" });
    expect(f.db.address.create).not.toHaveBeenCalled();
  });
  it("preserves the selected historical tariff version without storing a custom key in the core enum", async () => {
    const o = order(), version = "marketplace-courier:CLIENT_EXPRESS:2:quote-1";
    o.checkoutStoreGroup.deliveryQuoteVersion = version;
    f.db.marketplaceStoreOrder.findUnique.mockResolvedValue(o);
    f.db.pricingQuote.findUnique.mockResolvedValue(quote(undefined, { calculationVersion: "marketplace-courier-tariff-v1", ruleSnapshot: { policyAuthority: "existing_courier_tariffs", serviceKey: "CLIENT_EXPRESS", serviceVersion: 2, serviceDefinitionId: "express-v2", parcelClassification: { status: "CLASSIFIED", weightKg: 2.5, sizeClass: "SMALL" } } }));
    f.db.deliveryServiceDefinition.findUnique.mockResolvedValue({ id: "express-v2", stableKey: "CLIENT_EXPRESS", versionNumber: 2, displayName: "Express", operationalMode: "FULL_DIGITAL", status: "RETIRED" });
    await expect(create(version)).resolves.toMatchObject({ courierOrderId: "courier-1" });
    expect(f.db.deliveryServiceDefinition.findUnique).toHaveBeenCalledWith({ where: { id: "express-v2" } });
    expect(f.db.order.create).toHaveBeenCalledWith({ data: expect.objectContaining({ deliveryType: "PARCEL_DOCUMENT", pricingSnapshot: expect.objectContaining({ serviceName: "Express", input: { actualWeightKg: 2.5 }, rule: { serviceKey: "CLIENT_EXPRESS", parcelSize: "SMALL" }, deliveryServiceDefinition: expect.objectContaining({ id: "express-v2", stableKey: "CLIENT_EXPRESS", versionNumber: 2 }) }) }) });
  });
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
