import { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import { createPrismaSubscriptionPaymentSuccessHookRepository } from "@/lib/subscriptions/subscription-payment-success-hook.service";

function fixture() {
  const decimal = (value: string) => new Prisma.Decimal(value);
  const authority = { id: "authority", provider: "PAYSTACK", status: "ACTIVE", providerTokenFingerprint: null };
  const invoice = { id: "invoice", contractId: "contract", billingCycleId: "cycle", publicReference: "invoice-ref", payerUserId: "payer", status: "ISSUED", currency: "ZAR", subtotal: decimal("9"), taxAmount: decimal("1"), total: decimal("10"), planSnapshot: {}, benefitSnapshot: [], supplierSnapshot: {}, legalDocumentVersion: "v1",
    contract: { status: "ACTIVE", paymentAuthority: authority, contractedPrice: decimal("10"), planVersionId: "plan" },
    billingCycle: { id: "cycle", cycleNumber: 1, status: "PAYMENT_PENDING", periodStart: new Date("2030-01-01"), periodEnd: new Date("2030-02-01") },
  };
  const payment = { id: "payment", publicReference: "payment-ref", subscriptionInvoiceId: "invoice", userId: "payer", subjectType: "SUBSCRIPTION_INVOICE", status: "SUCCEEDED", successLedgerJournalId: "journal", amount: decimal("10"), successWebhookEvent: { safePayloadSnapshot: { recurringTokenFingerprint: "fingerprint" } } };
  const settlement = { status: "SETTLED", paymentId: "payment", billingCycleId: "cycle" };
  const nextCycle = { id: "next", status: "SCHEDULED", periodStart: new Date("2030-02-01"), periodEnd: new Date("2030-03-01"), billingDate: new Date("2030-02-01"), amountDue: decimal("10") };
  const invoiceUpsert = vi.fn(async ({ create }: { create: unknown }) => create);
  const writes = () => ({ update: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() });
  const tx = {
    $queryRaw: vi.fn(), payment: { findUnique: vi.fn(async () => payment) },
    subscriptionInvoice: { findUnique: vi.fn(async () => invoice), update: vi.fn(), upsert: invoiceUpsert },
    subscriptionInvoiceSettlement: { findUnique: vi.fn(async () => settlement) },
    subscriptionPaymentAuthority: writes(), subscriptionRenewalApplication: writes(),
    subscriptionBillingCycle: { ...writes(), upsert: vi.fn(async () => nextCycle) },
    subscriptionContract: writes(), subscriptionBenefitDefinition: { findMany: vi.fn(async () => []) },
    subscriptionRevenueRecognitionSchedule: writes(), subscriptionRenewalJob: writes(), subscriptionContractStatusHistory: writes(), subscriptionEventIntent: writes(),
    ledgerAccount: { findMany: vi.fn(async () => []) },
  };
  const database = { $transaction: async (fn: (client: unknown) => Promise<unknown>) => fn(tx) };
  const repository = createPrismaSubscriptionPaymentSuccessHookRepository(database);
  return { repository, tx, authority, invoice, settlement, nextCycle, input: { paymentId: "payment", invoiceId: "invoice", operationId: "op" } };
}

it("creates a fenced next invoice before the renewal job becomes eligible", async () => {
  const { repository, tx, input } = fixture();
  expect(await repository.settleAndActivatePaidInvoice(input)).toEqual({ outcome: "ACTIVATED" });
  expect(tx.subscriptionInvoice.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { billingCycleId: "next" }, create: expect.objectContaining({ payerUserId: "payer", total: new Prisma.Decimal("10"), taxAmount: new Prisma.Decimal("1"), status: "ISSUED", dueAt: new Date("2030-02-01") }), update: {} }));
  expect(tx.subscriptionInvoice.upsert.mock.invocationCallOrder[0]).toBeLessThan(tx.subscriptionRenewalJob.upsert.mock.invocationCallOrder[0]);
});

it("does not reactivate a paused authority or post an application for unverified settlement", async () => {
  const { repository, tx, input, authority, settlement } = fixture();
  authority.status = "PAUSED";
  expect(await repository.settleAndActivatePaidInvoice(input)).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
  authority.status = "ACTIVE";
  settlement.status = "REVERSED";
  expect(await repository.settleAndActivatePaidInvoice(input)).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionPaymentAuthority.update).not.toHaveBeenCalled();
  expect(tx.subscriptionRenewalApplication.upsert).not.toHaveBeenCalled();
});

it("refuses a mismatched next-cycle charge instead of attaching an invoice to it", async () => {
  const { repository, tx, input, nextCycle } = fixture();
  nextCycle.amountDue = new Prisma.Decimal("99");
  await expect(repository.settleAndActivatePaidInvoice(input)).rejects.toMatchObject({ code: "SUBSCRIPTION_RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionInvoice.upsert).not.toHaveBeenCalled();
  expect(tx.subscriptionRenewalJob.upsert).not.toHaveBeenCalled();
});
