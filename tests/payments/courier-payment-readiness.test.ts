import { Prisma } from "@prisma/client";
import { describeCourierOrderPaymentSplitFromDb } from "@/lib/services/courier-payment-split-summary";
import { describe, expect, it, vi } from "vitest";
import { getCourierPaymentReadiness, requirePaymentBeforeCourierProgress } from "@/lib/services/courier-payment-readiness.service";
const payment = { id: "payment-id", subjectType: "COURIER_ORDER", orderId: "order-1", isQaAcceptance: false, publicReference: "pay_123", status: "SUCCEEDED", amount: new Prisma.Decimal("205.85"), successLedgerJournalId: "journal_1", providerConfirmedAt: new Date(), provider: "PAYSTACK", succeededAt: new Date() };
const splitMeta = { walletSplit: true, walletAmount: "25.00", walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" };
function splitJournal() {
  const amount = new Prisma.Decimal("25.00");
  return {
    id: "posted-wallet-consume-journal", type: "ACCOUNT_TRANSFER", currency: "ZAR", sourceReference: "WALLET_CONSUME:PAY_123",
    totalDebits: amount, totalCredits: amount, reversalOfJournalId: null, reversalJournal: null as null | { id: string },
    metadata: { category: "WALLET_SPEND_CONSUMPTION", fromReserved: true, subjectType: "COURIER_ORDER", subjectId: "order-1", subjectReference: payment.publicReference, amount: "25.00", ownerType: "CUSTOMER", ownerId: "customer-1" },
    entries: [
      { direction: "DEBIT", amount, account: { code: "CUSTOMER-RESERVED-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "CUSTOMER", ownerId: "customer-1", isQaIsolated: false } } },
      { direction: "CREDIT", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
    ],
  };
}
function externalReceipt(p: typeof payment) {
  const { amount } = p;
  return { id: p.successLedgerJournalId, type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", correlationId: p.publicReference,
    totalDebits: amount, totalCredits: amount, reversalOfJournalId: null, reversalJournal: null,
    entries: [
      { direction: "DEBIT", amount, account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
      { direction: "CREDIT", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
    ] };
}
function persistedOrder(order: Record<string, unknown>) {
  const payments = (order.payments as (typeof payment & { metadata?: typeof splitMeta; successLedgerJournal?: unknown })[] ?? []).map(p => ({
    ...p, currency: "ZAR", successLedgerJournal: "successLedgerJournal" in p ? p.successLedgerJournal : externalReceipt(p),
  }));
  const digitalTotal = payments[0]?.amount.add(payments[0].metadata?.walletSplit ? payments[0].metadata.walletAmount : 0);
  return { customerId: "customer-1", storeId: null, isQaAcceptance: false, priceEstimate: digitalTotal, ...order, payments };
}
const query = (order: Record<string, unknown>, journal: ReturnType<typeof splitJournal> | null = splitJournal()) => ({
  order: { findMany: vi.fn().mockResolvedValue([persistedOrder(order)]) }, ledgerJournal: { findUnique: vi.fn().mockResolvedValue(journal) },
});
const base = { id: "order-1", payments: [], cashOnDelivery: null, marketplaceStoreOrderBridge: null };
function collectedQuery(order: Record<string, unknown>, amountZar: string) {
  const amount = new Prisma.Decimal(amountZar);
  const cod = {
    ...order.cashOnDelivery as object,
    publicReference: "COD-1", collectorDriverId: "driver-1",
    collectionOperationId: "op-1", collectionJournalId: "cash-journal",
    collectedAt: new Date(), cashCollected: amount, cashObligation: amount,
  };
  const journal = {
    id: "cash-journal", type: "GENERAL", currency: "ZAR",
    sourceReference: "COD:COD-1:COLLECTION", correlationId: "COD-1",
    idempotencyKey: "cod-collect:op-1",
    totalDebits: amount, totalCredits: amount, reversalOfJournalId: null, reversalJournal: null,
    entries: [
      { direction: "DEBIT", lineCode: "DRIVER_CASH_CUSTODY", amount, account: { code: "DRIVER-COD-CASH-DRIVER1", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR", wallet: { ownerType: "DRIVER", ownerId: "driver-1", isQaIsolated: false } } },
      { direction: "CREDIT", lineCode: "CUSTOMER_FUNDS_HELD", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
    ],
  };
  return { order: { findMany: vi.fn().mockResolvedValue([persistedOrder({ ...order, cashOnDelivery: cod })]) }, ledgerJournal: { findUnique: vi.fn().mockResolvedValue(journal) } };
}

describe("courier payment readiness", () => {
  it("treats a canonical settled parcel payment as eligible", async () => { const db = query({ ...base, payments: [payment] }); const result = await getCourierPaymentReadiness("order-1", db as never); expect(result).toMatchObject({ status: "PAID", dispatchEligible: true, paymentReference: "pay_123" }); });
  it("blocks a successful provider status without financial ledger posting", async () => { const db = query({ ...base, payments: [{ ...payment, successLedgerJournalId: null }] }); expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false }); });
  it("blocks not-yet-paid online parcel payments", async () => { const db = query({ ...base, payments: [{...payment, status:"REQUIRES_ACTION",successLedgerJournalId:null}] }); expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAYMENT_REQUIRED", dispatchEligible: false }); });
  it("does not misrepresent authorised full COD as paid, but permits dispatch", async () => { const db = query({ ...base, cashOnDelivery:{ policyMode:"FULL_COD", digitalRequired: new Prisma.Decimal(0), cashObligation:{toFixed:()=>"170.00"},cashCollected:{toFixed:()=>"0.00"},status:"READY_FOR_COLLECTION"} }); expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "CASH_DUE_ON_DELIVERY", dispatchEligible:true }); });
  it("shows no cash outstanding once the driver records the entire full COD fee", async () => {
    const db = collectedQuery({ ...base, cashOnDelivery: {
      policyMode: "FULL_COD", digitalRequired: new Prisma.Decimal(0), status: "COLLECTED",
    } }, "179.00");
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "CASH_COLLECTED", dispatchEligible: true, cashDue: "0.00",
      amount: "179.00",
    });
  });
  it("blocks readiness when a full collected amount lacks a custody journal", async () => {
    const db = collectedQuery({ ...base, cashOnDelivery: { policyMode: "FULL_COD", digitalRequired: new Prisma.Decimal(0), status: "COLLECTED" } }, "179.00");
    db.ledgerJournal.findUnique.mockResolvedValue(null);
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
  });
  it("blocks dispatch if driver reported failed cash collection", async () => {
    const db = query({ ...base, cashOnDelivery: {
      policyMode: "FULL_COD", digitalRequired: new Prisma.Decimal(0),
      cashObligation: { toFixed: () => "205.85" },
      cashCollected: { toFixed: () => "0.00" }, status: "COLLECTION_FAILED",
    } });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "RECONCILIATION_REQUIRED", dispatchEligible: false,
    });
  });
  it("blocks dispatch on incomplete or malformed full COD financial records", async () => {
    const db = query({ ...base, cashOnDelivery: {
      policyMode: "FULL_COD", digitalRequired: new Prisma.Decimal(0),
      cashObligation: { toFixed: () => "205.85" },
      cashCollected: { toFixed: () => "0.00" }, status: "PENDING",
    } });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "RECONCILIATION_REQUIRED", dispatchEligible: false,
    });
  });
  it("does not call a paid deposit a fully paid delivery when cash is still outstanding", async () => {
    const db=query({...base,payments:[{ ...payment, amount: new Prisma.Decimal("85.00") }],cashOnDelivery:{
      policyMode:"DEPOSIT_PLUS_COD", status: "READY_FOR_COLLECTION", paymentId: "payment-id",
      digitalRequired: new Prisma.Decimal(85),digitalPaid:{toFixed:()=> "85.00"},cashObligation:{toFixed:()=>"120.85"},
    }});
    expect(await getCourierPaymentReadiness("order-1",db as never)).toMatchObject({
      status:"DEPOSIT_PAID_CASH_DUE",dispatchEligible:true,cashDue:"120.85",paymentReference:"pay_123",
    });
  });
  it("keeps high-risk commitment restrictions after a successful digital deposit", async () => {
    const cashOnDelivery = {
      policyMode: "DEPOSIT_PLUS_COD", status: "READY_FOR_COLLECTION", paymentId: "payment-id",
      digitalRequired: new Prisma.Decimal(85), digitalPaid: { toFixed: () => "85.00" },
      cashObligation: { toFixed: () => "85.00" },
      events: [
        { eventType: "DEPOSIT_VERIFIED", safeEvidence: { journalId: "journal-1" } },
        { eventType: "COMMITTED", safeEvidence: { originRegionId: "restricted", highRiskRegionIdsAtDecision: ["restricted"] } },
      ],
    };
    const payments = [{ ...payment, amount: new Prisma.Decimal("85.00") }];
    const db = query({ ...base, payments, cashOnDelivery });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "PAYMENT_REQUIRED", dispatchEligible: false, reasonCode: "CASH_RISK_RESTRICTED",
    });
    expect(db.order.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ cashOnDelivery: expect.objectContaining({
        select: expect.objectContaining({ events: expect.objectContaining({ take: 2 }) }),
      }) }),
    }));
    const collected = collectedQuery({ ...base, payments, cashOnDelivery: { ...cashOnDelivery, status: "COLLECTED" } }, "85.00");
    expect(await getCourierPaymentReadiness("order-1", collected as never)).toMatchObject({ status: "CASH_COLLECTED", dispatchEligible: true });
  });
  it("requires verified digital deposit for mixed COD", async () => { const db=query({...base,cashOnDelivery:{policyMode:"DEPOSIT_PLUS_COD",digitalRequired: new Prisma.Decimal(85),cashObligation:{toFixed:()=>"85.00"}}}); expect(await getCourierPaymentReadiness("order-1",db as never)).toMatchObject({status:"PAYMENT_REQUIRED",dispatchEligible:false}); });
  it("blocks a payment explicitly held for reconciliation despite a posted journal", async () => {
    const db = query({ ...base, payments: [{ ...payment, reconciliationStatus: "REQUIRED" }] });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "RECONCILIATION_REQUIRED", dispatchEligible: false,
    });
  });
  it("blocks deposit COD dispatch until deposit activation and exact amount agree", async () => {
    for (const [status, amount] of [
      ["PENDING", "85.00"],
      ["COLLECTION_FAILED", "85.00"],
      ["READY_FOR_COLLECTION", "85.01"],
    ]) {
      const db = query({ ...base, payments: [{ ...payment, amount: new Prisma.Decimal(amount) }], cashOnDelivery: {
        policyMode: "DEPOSIT_PLUS_COD", status, paymentId: "payment-id",
        digitalRequired: new Prisma.Decimal(85), digitalPaid: { toFixed: () => "85.00" },
        cashObligation: { toFixed: () => "120.85" },
      } });
      expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
        status: "RECONCILIATION_REQUIRED", dispatchEligible: false,
      });
    }
  });
  it("accepts actual provider + reserved wallet deposit when immutable COD evidence agrees", async () => {
    const db = query({ ...base, payments: [{
      ...payment,
      amount: new Prisma.Decimal("60.00"),
      metadata: splitMeta,
    }], cashOnDelivery: {
      paymentId: "payment-id",
      policyMode: "DEPOSIT_PLUS_COD", status: "READY_FOR_COLLECTION",
      digitalRequired: new Prisma.Decimal(85), digitalPaid: { toFixed: () => "85.00" },
      cashObligation: { toFixed: () => "85.00" },
      events: [{ safeEvidence: { walletJournalId: "posted-wallet-consume-journal", walletAmount: "25.00", providerAmount: "60.00" } }],
    } });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "DEPOSIT_PAID_CASH_DUE", dispatchEligible: true, cashDue: "85.00", amount: "85.00",
    });
  });
  it("refuses split-wallet COD when journal link is missing or wallet/provider sums disagree", async () => {
    for (const evidence of [
      { walletJournalId: null, walletAmount: "25.00", providerAmount: "60.00" },
      { walletJournalId: "unrelated-journal", walletAmount: "25.00", providerAmount: "60.00" },
      { walletJournalId: "journal", walletAmount: "24.00", providerAmount: "60.00" },
      { walletJournalId: "journal", walletAmount: "25.00", providerAmount: "59.00" },
    ]) {
      const db = query({ ...base, payments: [{
        ...payment, amount: new Prisma.Decimal("60.00"),
        metadata: splitMeta,
      }], cashOnDelivery: {
        paymentId: "payment-id", policyMode: "DEPOSIT_PLUS_COD", status: "READY_FOR_COLLECTION",
        digitalRequired: new Prisma.Decimal(85), digitalPaid: { toFixed: () => "85.00" },
        cashObligation: { toFixed: () => "85.00" },
        events: [{ safeEvidence: evidence }],
      } });
      expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
        status: "RECONCILIATION_REQUIRED", dispatchEligible: false,
      });
    }
  });
  it("uses the original checkout's verified full payment for bridged marketplace courier orders", async () => {
    const marketplacePayment = { ...payment, currency: "ZAR", orderId: null, subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: "checkout-1", marketplaceOrderId: "parent-1", successLedgerJournal: externalReceipt(payment) };
    const db = query({ ...base, marketplaceStoreOrderBridge: { storeOrder: { marketplaceOrder: { id: "parent-1", digitalRequired: payment.amount, checkout: { id: "checkout-1", customerUserId: "customer-1" }, payment: marketplacePayment } } } });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAID", dispatchEligible: true, paymentReference: "pay_123", paymentScope: "MARKETPLACE_CHECKOUT" });
  });
  it("missing orders cannot be cleared for dispatch", async () => { const db = { order: { findMany: vi.fn().mockResolvedValue([]) } }; expect(await getCourierPaymentReadiness("missing", db as never)).toMatchObject({status:"UNKNOWN",dispatchEligible:false}); });
});

describe("admin courier progress payment gate", () => {
  const unpaid = { status: "PAYMENT_REQUIRED" as const, dispatchEligible: false, paymentReference: null, amount: null, cashDue: null };
  it("blocks confirmation, pickup and delivery progress without ledger or approved FULL_COD authorization", () => {
    for (const status of ["CONFIRMED", "PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELIVERED"]) {
      expect(() => requirePaymentBeforeCourierProgress(status, unpaid)).toThrow(/payment/i);
    }
    expect(() =>
      requirePaymentBeforeCourierProgress("CONFIRMED", {
        ...unpaid,
        status: "RECONCILIATION_REQUIRED",
        reasonCode: "PAYMENT_LEDGER_RECONCILIATION_REQUIRED",
      }),
    ).toThrow(/reconciliation/i);
    expect(() =>
      requirePaymentBeforeCourierProgress("CONFIRMED", {
        ...unpaid,
        reasonCode: "COD_DEPOSIT_PENDING",
      }),
    ).toThrow(/deposit/i);
    expect(() =>
      requirePaymentBeforeCourierProgress("CONFIRMED", {
        ...unpaid,
        reasonCode: "COD_POLICY_NOT_ACTIVE",
      }),
    ).toThrow(/Cash-on-delivery authorization is not active/i);
  });
  it("allows cancellation/failure without payment and verified PAID/COD confirmation and progress", () => {
    for (const status of ["CANCELLED", "FAILED"]) {
      expect(() => requirePaymentBeforeCourierProgress(status, unpaid)).not.toThrow();
    }
    expect(() =>
      requirePaymentBeforeCourierProgress("CONFIRMED", { ...unpaid, status: "PAID", dispatchEligible: true }),
    ).not.toThrow();
    expect(() =>
      requirePaymentBeforeCourierProgress("CONFIRMED", { ...unpaid, status: "DEPOSIT_PAID_CASH_DUE", dispatchEligible: true }),
    ).not.toThrow();
    expect(() =>
      requirePaymentBeforeCourierProgress("CONFIRMED", { ...unpaid, status: "CASH_DUE_ON_DELIVERY", dispatchEligible: true }),
    ).not.toThrow();
    expect(() =>
      requirePaymentBeforeCourierProgress("PICKED_UP", { ...unpaid, status: "CASH_DUE_ON_DELIVERY", dispatchEligible: true }),
    ).not.toThrow();
  });
  it("keeps 50/50 DEPOSIT_PLUS_COD eligible once exact driver cash is COLLECTED or RECONCILED, while blocking under-collected cash", async () => {
    for (const [codStatus, expectedStatus] of [
      ["COLLECTED", "CASH_COLLECTED"],
      ["UNDER_RECONCILIATION", "CASH_COLLECTED"],
      ["RECONCILED", "CASH_RECONCILED"],
    ] as const) {
      const db = collectedQuery({
        ...base,
        payments: [{ ...payment, amount: new Prisma.Decimal("85.00") }],
        cashOnDelivery: {
          policyMode: "DEPOSIT_PLUS_COD",
          status: codStatus,
          paymentId: "payment-id",
          digitalRequired: new Prisma.Decimal(85),
          digitalPaid: { toFixed: () => "85.00" },
          cashObligation: { toFixed: () => "85.00" },
          cashCollected: { toFixed: () => "85.00" },
        },
      }, "85.00");
      expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
        status: expectedStatus,
        dispatchEligible: true,
        cashDue: "0.00",
        amount: "170.00",
      });
    }

    const shortCollected = query({
      ...base,
      payments: [{ ...payment, amount: new Prisma.Decimal("85.00") }],
      cashOnDelivery: {
        policyMode: "DEPOSIT_PLUS_COD",
        status: "COLLECTED",
        paymentId: "payment-id",
        digitalRequired: new Prisma.Decimal(85),
        digitalPaid: { toFixed: () => "85.00" },
        cashObligation: { toFixed: () => "85.00" },
        cashCollected: { toFixed: () => "50.00" },
      },
    });
    expect(await getCourierPaymentReadiness("order-1", shortCollected as never)).toMatchObject({
      status: "RECONCILIATION_REQUIRED",
      dispatchEligible: false,
    });
  });
});

describe("inconsistent cash records", () => {
  it.each([
    ["FULL_COD", "0.00"],
    ["DEPOSIT_PLUS_COD", "0.01"],
    ["DEPOSIT_PLUS_COD", "-1.00"],
    ["DEPOSIT_PLUS_COD", "206.00"],
  ])("holds %s with a digital deposit and inconsistent cash %s", async (policyMode, collected) => {
    const db = query({ ...base, payments: [payment], cashOnDelivery: {
      policyMode, status: "READY_FOR_COLLECTION", paymentId: payment.id,
      digitalRequired: new Prisma.Decimal("205.85"), digitalPaid: { toFixed: () => "205.85" },
      cashObligation: { toFixed: () => "205.85" }, cashCollected: { toFixed: () => collected },
    } });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({
      status: "RECONCILIATION_REQUIRED", dispatchEligible: false,
    });
  });
});

it("keeps pickup available while holding final delivery for an outstanding cash balance", () => {
  for (const status of ["DEPOSIT_PAID_CASH_DUE", "CASH_DUE_ON_DELIVERY"] as const) {
    const due = { dispatchEligible: true, status };
    expect(() => requirePaymentBeforeCourierProgress("PICKED_UP", due)).not.toThrow();
    for (const target of ["DELIVERED", "COMPLETED"]) {
      expect(() => requirePaymentBeforeCourierProgress(target, due)).toThrow(/outstanding cash/);
      expect(() => requirePaymentBeforeCourierProgress(target, { ...due, status: "CASH_COLLECTED" })).not.toThrow();
    }
  }
});

describe("courier receipt and split-wallet custody safeguards", () => {
  it.each(["missing ledger", "wrong journal", "foreign reference", "wrong currency", "wrong journal type", "wrong account", "short receipt", "underfunded quote", "foreign order", "QA payment"])("blocks successful provider payments with %s", async defect => {
    const receipt = externalReceipt(payment);
    const order = { ...base, priceEstimate: payment.amount, payments: [{ ...payment, successLedgerJournal: receipt as typeof receipt | null }] };
    if (defect === "missing ledger") order.payments[0].successLedgerJournal = null;
    if (defect === "wrong journal") receipt.id = "foreign-journal";
    if (defect === "foreign reference") receipt.correlationId = "other-payment";
    if (defect === "wrong currency") receipt.currency = "USD";
    if (defect === "wrong journal type") receipt.type = "ACCOUNT_TRANSFER";
    if (defect === "wrong account") receipt.entries[1].account.code = "FOREIGN-HELD";
    if (defect === "short receipt") receipt.totalCredits = new Prisma.Decimal("0.01");
    if (defect === "underfunded quote") order.priceEstimate = payment.amount.add(1);
    if (defect === "foreign order") order.payments[0].orderId = "other-order";
    if (defect === "QA payment") order.payments[0].isQaAcceptance = true;
    const readiness = await getCourierPaymentReadiness("order-1", query(order) as never);
    expect(readiness).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
    expect(() => requirePaymentBeforeCourierProgress("PICKUP_SCHEDULED", readiness)).toThrow();
  });
  it("does not count another customer's genuine split receipt", async () => {
    const journal = splitJournal();
    journal.metadata.ownerId = "foreign-customer";
    journal.entries[0].account.wallet.ownerId = "foreign-customer";
    const db = query({ ...base, payments: [{ ...payment, metadata: { ...splitMeta, walletOwnerId: "foreign-customer" } }] }, journal);
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
  });

  it.each(["PAYSTACK", "MANUAL"])("blocks %s funding after its exact journal is reversed", async provider => {
    const reversed = query({ ...base, payments: [{ ...payment, provider, successLedgerJournal: { reversalOfJournalId: null, reversalJournal: { id: "reverse" } } }] });
    const readiness = await getCourierPaymentReadiness("order-1", reversed as never);
    expect(readiness).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
    expect(() => requirePaymentBeforeCourierProgress("PICKED_UP", readiness)).toThrow();
    expect(() => requirePaymentBeforeCourierProgress("DELIVERED", readiness)).toThrow();
  });
  it("accepts actual split consumption for ordinary digital parcels", async () => {
    const db = query({ ...base, payments: [{ ...payment, metadata: splitMeta }] });
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAID", dispatchEligible: true, amount: "230.85" });
    expect(db.ledgerJournal.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey: "wallet-consume:paystack:wallet-consume:pay_123" } }));
  });
  it.each(["missing", "reversed", "wrong-subject", "wrong-owner", "wrong-amount"])("holds ordinary digital parcels for %s split evidence", async defect => {
    const journal = splitJournal();
    if (defect === "reversed") journal.reversalJournal = { id: "reverse" };
    if (defect === "wrong-subject") journal.metadata.subjectId = "different-order";
    if (defect === "wrong-owner") journal.entries[0].account.wallet.ownerId = "different-user";
    if (defect === "wrong-amount") journal.totalCredits = new Prisma.Decimal("24.99");
    const db = query({ ...base, payments: [{ ...payment, metadata: splitMeta }] }, defect === "missing" ? null : journal);
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
  });
  it("does not require consumption from an order whose payment is still pending", async () => {
    const db = query({ ...base, payments: [{ ...payment, status: "PROVIDER_PENDING", successLedgerJournalId: null, metadata: splitMeta }] }, null);
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAYMENT_REQUIRED", dispatchEligible: false });
    expect(db.ledgerJournal.findUnique).not.toHaveBeenCalled();
  });
});

describe("full-wallet courier funding authority", () => {
  const amount = new Prisma.Decimal("115.00");
  const paid = {
    ...payment, provider: "MANUAL", amount, currency: "ZAR",
    creationIdempotencyKey: "wallet-op",
    metadata: { walletSettled: true, walletAmount: "115.00", walletJournalId: "journal_1", walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" },
  };
  const direct = {
    ...base, orderNumber: "KT-TEST-1", customerId: "customer-1",
    storeId: null, priceEstimate: amount, isQaAcceptance: false, payments: [paid],
  };
  function receipt(ownerType = "CUSTOMER", ownerId = "customer-1", subjectType = "COURIER_ORDER", subjectId = "order-1", subjectReference = "KT-TEST-1") {
    return {
      id: "journal_1", type: "ACCOUNT_TRANSFER", currency: "ZAR", sourceReference: `WALLET_CONSUME:${subjectReference}`,
      idempotencyKey: "wallet-consume:wallet-op", correlationId: paid.publicReference,
      totalDebits: amount, totalCredits: amount, reversalOfJournalId: null, reversalJournal: null as null | { id: string },
      metadata: { category: "WALLET_SPEND_CONSUMPTION", fromReserved: false, operationId: "wallet-op",
        subjectType, subjectId, subjectReference, amount: "115.00", ownerType, ownerId },
      entries: [
        { direction: "DEBIT", amount, account: { code: "WALLET-AVAILABLE-ZAR", purpose: ownerType === "CUSTOMER" ? "CUSTOMER_WALLET_AVAILABLE" : "STORE_REFERRAL_WALLET_AVAILABLE", category: "LIABILITY", currency: "ZAR", wallet: { ownerType, ownerId, isQaIsolated: false } } },
        { direction: "CREDIT", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
      ],
    };
  }
  const walletQuery = (order: Record<string, unknown>, journal: ReturnType<typeof receipt> | null = receipt()) => ({
    order: { findMany: vi.fn().mockResolvedValue([order]) }, ledgerJournal: { findUnique: vi.fn().mockResolvedValue(journal) },
  });

  it("accepts a customer parcel funded by the exact original wallet consumption", async () => {
    const db = walletQuery(direct);
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAID", dispatchEligible: true, amount: "115.00" });
    expect(db.ledgerJournal.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "journal_1" } }));
  });

  it("accepts an independently verified store wallet for the store's own parcel", async () => {
    const storePayment = { ...paid, metadata: { ...paid.metadata, walletOwnerType: "STORE", walletOwnerId: "store-1" } };
    const db = walletQuery({ ...direct, storeId: "store-1", payments: [storePayment] }, receipt("STORE", "store-1"));
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAID", dispatchEligible: true });
  });

  it("checks the original marketplace checkout buyer instead of the delivery store wallet", async () => {
    const marketplacePayment = { ...paid, subjectType: "MARKETPLACE_CHECKOUT", orderId: null, marketplaceCheckoutId: "checkout-1", marketplaceOrderId: "marketplace-1" };
    const db = walletQuery({ ...direct, storeId: "store-1", payments: [], priceEstimate: new Prisma.Decimal("90.00"),
      marketplaceStoreOrderBridge: { storeOrder: { marketplaceOrder: {
        id: "marketplace-1", digitalRequired: amount,
        checkout: { id: "checkout-1", publicReference: "CHECKOUT-1", customerUserId: "customer-1" },
        payment: marketplacePayment,
      } } },
    }, receipt("CUSTOMER", "customer-1", "MARKETPLACE_CHECKOUT", "checkout-1", "CHECKOUT-1"));
    expect(await getCourierPaymentReadiness("order-1", db as never)).toMatchObject({ status: "PAID", dispatchEligible: true, paymentScope: "MARKETPLACE_CHECKOUT", amount: "115.00" });
  });

  it.each(["missing", "reversed", "foreign subject", "foreign wallet", "wrong amount", "wrong posting", "missing wallet metadata", "underfunded parcel", "QA mismatch"] as const)(
    "blocks pickup and delivery for %s evidence despite a succeeded MANUAL payment", async defect => {
      const journal = receipt();
      const order = { ...direct, payments: [{ ...paid }] };
      if (defect === "reversed") journal.reversalJournal = { id: "reversal" };
      if (defect === "foreign subject") journal.metadata.subjectId = "other-parcel";
      if (defect === "foreign wallet") {
        journal.metadata.ownerId = "other-customer";
        journal.entries[0].account.wallet.ownerId = "other-customer";
        order.payments[0].metadata = { ...paid.metadata, walletOwnerId: "other-customer" };
      }
      if (defect === "wrong amount") journal.totalDebits = new Prisma.Decimal("114.99");
      if (defect === "wrong posting") journal.correlationId = "different-payment";
      if (defect === "missing wallet metadata") order.payments[0].metadata = { ...paid.metadata, walletSettled: false };
      if (defect === "underfunded parcel") order.priceEstimate = new Prisma.Decimal("116.00");
      if (defect === "QA mismatch") order.isQaAcceptance = true;
      const readiness = await getCourierPaymentReadiness("order-1", walletQuery(order, defect === "missing" ? null : journal) as never);
      expect(readiness).toMatchObject({ status: "RECONCILIATION_REQUIRED", dispatchEligible: false });
      expect(() => requirePaymentBeforeCourierProgress("PICKED_UP", readiness)).toThrow();
      expect(() => requirePaymentBeforeCourierProgress("DELIVERED", readiness)).toThrow();
    },
  );
});

describe("courier payment notification amounts", () => {
  const captured = {
    ...payment, amount: new Prisma.Decimal("60.00"), currency: "ZAR",
    successLedgerJournal: { ...externalReceipt({ ...payment, amount: new Prisma.Decimal("60.00") }), reversalJournal: null as null | { id: string } },
    metadata: splitMeta,
  };
  const order = {
    ...base, orderNumber: "KT-TEST-1", priceEstimate: new Prisma.Decimal("170.00"), customerId: "customer-1", storeId: null, isQaAcceptance: false,
    payments: [captured],
  };
  const summaryDb = (override: Record<string, unknown> = {}, journal: ReturnType<typeof splitJournal> | null = splitJournal()) => ({
    order: { findUnique: vi.fn().mockResolvedValue({ ...order, ...override }) },
    ledgerJournal: { findUnique: vi.fn().mockResolvedValue(journal) },
  });
  const cod = {
    policyMode: "DEPOSIT_PLUS_COD", status: "READY_FOR_COLLECTION", paymentId: captured.id,
    authoritativePayable: new Prisma.Decimal("170.00"), digitalRequired: new Prisma.Decimal("85.00"),
    digitalPaid: new Prisma.Decimal("85.00"), cashObligation: new Prisma.Decimal("85.00"), cashCollected: new Prisma.Decimal("0.00"),
    events: [{ eventType: "DEPOSIT_VERIFIED", safeEvidence: { walletJournalId: "posted-wallet-consume-journal", walletAmount: "25.00", providerAmount: "60.00" } }],
  };
  it("certifies the exact consumed wallet and provider amounts, not the original quote", async () => {
    const db = summaryDb();
    const summary = await describeCourierOrderPaymentSplitFromDb(db as never, order.id, captured.publicReference);
    expect(summary).toMatchObject({ totalZar: "85.00", depositPaidZar: "85.00", walletPaidZar: "25.00", providerPaidZar: "60.00" });
    expect(summary?.paymentConfirmedBody).toContain("R25.00 wallet + R60.00 online");
    expect(db.order.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ payments: expect.objectContaining({ where: expect.objectContaining({ publicReference: captured.publicReference }) }) }),
    }));
  });
  it("never substitutes a different receipt or the unpaid quote", async () => {
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb() as never, order.id, "different-payment")).resolves.toBeNull();
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({ payments: [] }) as never, order.id)).resolves.toBeNull();
  });
  it("refuses unconsumed or reversed wallet reservations", async () => {
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({}, null) as never, order.id)).resolves.toBeNull();
    const reversed = { ...splitJournal(), reversalJournal: { id: "reversal" } };
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({}, reversed) as never, order.id)).resolves.toBeNull();
  });
  it("does not send an exact payment breakdown from a foreign external journal", async () => {
    const invalid = { ...captured, successLedgerJournal: { ...captured.successLedgerJournal, correlationId: "other-payment" } };
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({ payments: [invalid] }) as never, order.id)).resolves.toBeNull();
  });
  it("refuses reversed provider evidence", async () => {
    const reversed = { ...captured, successLedgerJournal: { ...captured.successLedgerJournal, reversalJournal: { id: "reversal" } } };
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({ payments: [reversed] }) as never, order.id)).resolves.toBeNull();
  });
  it("reports a genuinely paid split deposit separately from the remaining cash", async () => {
    const summary = await describeCourierOrderPaymentSplitFromDb(summaryDb({ cashOnDelivery: cod }) as never, order.id, captured.publicReference);
    expect(summary).toMatchObject({ mode: "DEPOSIT_PLUS_COD", totalZar: "170.00", depositPaidZar: "85.00", cashDueZar: "85.00" });
  });
  it.each([
    { status: "PENDING" },
    { paymentId: "different-payment" },
    { digitalPaid: new Prisma.Decimal("60.00") },
    { events: [] },
  ])("does not confirm an unactivated or mismatched deposit (%o)", async invalid => {
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({ cashOnDelivery: { ...cod, ...invalid } }) as never, order.id)).resolves.toBeNull();
  });
  it("attributes a wallet-only payment to its own ledger receipt", async () => {
    const walletOnly = { ...captured, provider: "MANUAL", creationIdempotencyKey: "wallet-op", metadata: { walletSettled: true, walletAmount: "60.00", walletJournalId: captured.successLedgerJournalId, walletOwnerType: "CUSTOMER", walletOwnerId: "customer-1" } };
    const receipt = { ...splitJournal(), id: walletOnly.successLedgerJournalId, idempotencyKey: "wallet-consume:wallet-op", correlationId: walletOnly.publicReference,
      sourceReference: "WALLET_CONSUME:KT-TEST-1", totalDebits: walletOnly.amount, totalCredits: walletOnly.amount,
      metadata: { ...splitJournal().metadata, fromReserved: false, operationId: "wallet-op", subjectReference: "KT-TEST-1", amount: "60.00" },
      entries: splitJournal().entries.map(entry => ({ ...entry, amount: walletOnly.amount, account: { ...entry.account, purpose: entry.direction === "DEBIT" ? "CUSTOMER_WALLET_AVAILABLE" : "HELD" } })),
    };
    const summary = await describeCourierOrderPaymentSplitFromDb(summaryDb({ payments: [walletOnly] }, receipt) as never, order.id);
    expect(summary).toMatchObject({ walletPaidZar: "60.00", providerPaidZar: "0.00", totalZar: "60.00" });
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({ payments: [walletOnly] }, null) as never, order.id)).resolves.toBeNull();
    const mismatched = { ...walletOnly, metadata: { ...walletOnly.metadata, walletAmount: "85.00" } };
    await expect(describeCourierOrderPaymentSplitFromDb(summaryDb({ payments: [mismatched] }, receipt) as never, order.id)).resolves.toBeNull();
  });
  it("distinguishes authorised full cash terms from digital confirmation", async () => {
    const full = { ...cod, policyMode: "FULL_COD", digitalPaid: new Prisma.Decimal(0), digitalRequired: new Prisma.Decimal(0), cashObligation: new Prisma.Decimal("170.00"), events: [] };
    const db = summaryDb({ cashOnDelivery: full, payments: [] });
    await expect(describeCourierOrderPaymentSplitFromDb(db as never, order.id)).resolves.toMatchObject({ mode: "FULL_COD", depositPaidZar: "0.00", cashDueZar: "170.00" });
    await expect(describeCourierOrderPaymentSplitFromDb(db as never, order.id, "unknown-ref")).resolves.toBeNull();
  });
});
