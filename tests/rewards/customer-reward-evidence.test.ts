import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { readCustomerRewardEvidenceInTx } from "@/lib/rewards/customer-reward-evidence.service";
import { courierProviderReceipt } from "../utils/courier-provider-receipt";

function fixture() {
  const now = new Date("2026-12-12T12:00:00.000Z");
  const amount = new Prisma.Decimal("100");
  const payment = {
    ...courierProviderReceipt({ orderId: "order", paymentId: "payment", reference: "pay", journalId: "journal", amount: "100" }),
    userId: "customer", updatedAt: now, succeededAt: now, providerConfirmedAt: now,
    totalRefundedAmount: new Prisma.Decimal(0), totalRefundReservedAmount: new Prisma.Decimal(0),
    successfulAttemptId: "attempt", successWebhookEventId: "event",
    order: { id: "order", orderNumber: "KT-1", customerId: "customer", priceEstimate: amount, cashOnDelivery: null },
    successfulAttempt: { id: "attempt", paymentId: "payment", provider: "PAYSTACK", status: "SUCCEEDED", amount, currency: "ZAR", merchantReference: "merchant", providerEnvironment: "PRODUCTION" },
    successWebhookEvent: { id: "event", paymentId: "payment", attemptId: "attempt", ledgerJournalId: "journal", provider: "PAYSTACK", merchantReference: "merchant", environment: "PRODUCTION", processingStatus: "APPLIED", sourceAddressVerified: true, signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true },
  };
  const findPayment = vi.fn().mockResolvedValue(payment);
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "locked" }]),
    user: { findUniqueOrThrow: vi.fn().mockResolvedValue({ role: "CUSTOMER", status: "ACTIVE", isQaAcceptance: false }) },
    payment: { findUniqueOrThrow: findPayment },
    order: { findUniqueOrThrow: vi.fn().mockResolvedValue({ status: "DELIVERED", pricingTaxAmount: new Prisma.Decimal("10"), updatedAt: now }) },
  } as unknown as Prisma.TransactionClient;
  return { payment, findPayment, tx };
}

describe("loyalty and cashback original customer funding", () => {
  it("recognizes the actual full receipt excluding the original VAT", async () => {
    const { tx } = fixture();
    const evidence = await readCustomerRewardEvidenceInTx(tx, "customer", "payment");
    expect(evidence.completed).toBe(true);
    expect(evidence.externalPaidAmount.toFixed(2)).toBe("100.00");
    expect(evidence.externalVatAmount.toFixed(2)).toBe("10.00");
  });

  it("rejects underfunded orders and reversed receipt journals before reward calculation", async () => {
    const { tx, payment, findPayment } = fixture();
    findPayment.mockResolvedValue({ ...payment, order: { ...payment.order, priceEstimate: new Prisma.Decimal("120") } });
    await expect(readCustomerRewardEvidenceInTx(tx, "customer", "payment")).rejects.toThrow(/original customer order/);
    findPayment.mockResolvedValue({ ...payment, successLedgerJournal: { ...payment.successLedgerJournal, reversalJournal: { id: "reversal" } } });
    await expect(readCustomerRewardEvidenceInTx(tx, "customer", "payment")).rejects.toThrow(/immutable ledger receipt/);
  });
});
