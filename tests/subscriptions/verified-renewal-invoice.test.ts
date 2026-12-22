import { Prisma } from "@prisma/client";
import { courierProviderReceipt } from "../utils/courier-provider-receipt";
import { expect, it, vi } from "vitest";
import { createPrismaSubscriptionPaymentSuccessHookRepository } from "@/lib/subscriptions/subscription-payment-success-hook.service";

function fixture() {
  const decimal = (value: string) => new Prisma.Decimal(value);
  const authority = { id: "authority", provider: "PAYSTACK", status: "ACTIVE", providerTokenFingerprint: null };
  const invoice = { id: "invoice", contractId: "contract", billingCycleId: "cycle", publicReference: "invoice-ref", payerUserId: "payer", status: "ISSUED", currency: "ZAR", subtotal: decimal("9"), taxAmount: decimal("1"), total: decimal("10"), planSnapshot: {}, benefitSnapshot: [], supplierSnapshot: {}, legalDocumentVersion: "v1",
    contract: { status: "ACTIVE", paymentAuthority: authority, contractedPrice: decimal("10"), planVersionId: "plan" },
    billingCycle: { id: "cycle", cycleNumber: 1, status: "PAYMENT_PENDING", periodStart: new Date("2030-01-01"), periodEnd: new Date("2030-02-01") },
  };
  const payment = { ...courierProviderReceipt({ orderId: "unused", paymentId: "payment", reference: "payment-ref", journalId: "journal", amount: "10" }),
    orderId: null, subscriptionInvoiceId: "invoice", userId: "payer", subjectType: "SUBSCRIPTION_INVOICE",
    succeededAt: new Date(), providerConfirmedAt: new Date(),
    successfulAttemptId: "attempt", successfulAttempt: { id: "attempt", paymentId: "payment", provider: "PAYSTACK", status: "SUCCEEDED", currency: "ZAR", amount: decimal("10"), providerReference: "provider-ref", providerEnvironment: "PRODUCTION", merchantReference: "invoice-ref" },
    successWebhookEventId: "event", successWebhookEvent: { id: "event", paymentId: "payment", attemptId: "attempt", provider: "PAYSTACK", environment: "PRODUCTION", merchantReference: "invoice-ref", ledgerJournalId: "journal", processingStatus: "APPLIED",
      sourceAddressVerified: true, signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true, safePayloadSnapshot: { recurringTokenFingerprint: "fingerprint" } } };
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
    subscriptionContract: writes(), subscriptionContractChange: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null), update: vi.fn() }, subscriptionBenefitDefinition: { findMany: vi.fn(async () => []) },
    subscriptionRevenueRecognitionSchedule: writes(), subscriptionRenewalJob: writes(), subscriptionContractStatusHistory: writes(), subscriptionEventIntent: writes(),
    ledgerAccount: { findMany: vi.fn(async () => []) },
  };
  const database = { $transaction: async (fn: (client: unknown) => Promise<unknown>) => fn(tx) };
  const repository = createPrismaSubscriptionPaymentSuccessHookRepository(database);
  return { repository, tx, authority, invoice, settlement, nextCycle, payment, input: { paymentId: "payment", invoiceId: "invoice", operationId: "op" } };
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

it("requires actual immutable Verify evidence before recurring receipt application", async () => {
  const { repository, tx, input, authority, payment } = fixture();
  Object.assign(authority, { mode: "PLATFORM_SCHEDULED_TOKEN", providerTokenReferenceEncrypted: "opaque-test-envelope" });
  Object.assign(payment, { provider: "PAYSTACK", successWebhookEvent: null, metadata: { verifiedVia: "PAYSTACK_VERIFY_API" } });
  expect(await repository.settleAndActivatePaidInvoice({ ...input, verifiedAuthority: { authorityId: authority.id, priorSealed: "opaque-test-envelope", sealed: "new-opaque-test-envelope", fingerprint: "fingerprint" } })).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionRenewalApplication.upsert).not.toHaveBeenCalled();
  expect(tx.subscriptionPaymentAuthority.update).not.toHaveBeenCalled();
});

it("accepts the canonical verified renewal receipt and rejects its later reversal", async () => {
  const { repository, tx, input, authority, payment } = fixture();
  Object.assign(authority, { mode: "PLATFORM_SCHEDULED_TOKEN", providerTokenReferenceEncrypted: "opaque-test-envelope" });
  const now = new Date(), amount = new Prisma.Decimal("10.00");
  const journal = { id: "journal", reference: "LJ-SUB", type: "EXTERNAL_PAYMENT_RECEIPT", correlationId: "payment-ref", sourceReference: "PAYSTACK:PAYMENT:PAYMENT-REF:COMPLETE", currency: "ZAR", totalDebits: amount, totalCredits: amount,
    metadata: { providerPaymentId: "123", provider: "PAYSTACK", paymentReference: "payment-ref", attemptReference: "attempt-ref", webhookEventReference: "verify:merchant" },
    entries: [
      { direction: "DEBIT", amount, account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
      { direction: "CREDIT", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
    ],
    reversalJournal: null as null | { id: string },
  };
  Object.assign(payment, {
    provider: "PAYSTACK", purpose: "ORDER", currency: "ZAR", successWebhookEvent: null, successWebhookEventId: null,
    reconciliationStatus: "RESOLVED", providerConfirmedAt: now, succeededAt: now, metadata: { verifiedVia: "PAYSTACK_VERIFY_API" },
    successfulAttemptId: "attempt", successfulAttempt: { id: "attempt", paymentId: "payment", provider: "PAYSTACK", providerEnvironment: "PRODUCTION",
      status: "SUCCEEDED", providerStatusCode: "success", providerConfirmedAt: now, completedAt: now, merchantReference: "merchant", publicReference: "attempt-ref", providerReference: "123", amount, currency: "ZAR" },
    successLedgerJournal: journal, statusHistory: [{ paymentId: "payment", attemptId: "attempt", reasonCode: "PAYSTACK_VERIFY_API_CONFIRMED", actorType: "PROVIDER", toStatus: "SUCCEEDED", metadata: { providerPaymentId: "123", ledgerJournalReference: "LJ-SUB" } }],
  });
  const command = { ...input, verifiedAuthority: { authorityId: authority.id, priorSealed: "opaque-test-envelope", sealed: "new-opaque-test-envelope", fingerprint: "fingerprint" } };
  expect(await repository.settleAndActivatePaidInvoice(command)).toEqual({ outcome: "ACTIVATED" });
  expect(tx.subscriptionRenewalApplication.upsert).toHaveBeenCalledOnce();
  journal.reversalJournal = { id: "reversal" };
  expect(await repository.settleAndActivatePaidInvoice(command)).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionRenewalApplication.upsert).toHaveBeenCalledOnce();
});


it("rejects a signed but unrelated subscription receipt before applying any entitlement", async () => {
  const { repository, tx, input, payment } = fixture();
  payment.successWebhookEvent.ledgerJournalId = "other-journal";
  expect(await repository.settleAndActivatePaidInvoice(input)).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionRenewalApplication.upsert).not.toHaveBeenCalled();
  payment.successWebhookEvent.ledgerJournalId = "journal";
  payment.successLedgerJournal.correlationId = "some-other-payment";
  expect(await repository.settleAndActivatePaidInvoice(input)).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionRenewalApplication.upsert).not.toHaveBeenCalled();
});

it("creates the scheduled replacement invoice without changing the already-paid contract", async () => {
  const { repository, tx, input, nextCycle } = fixture();
  const { createHash } = await import("node:crypto");
  const plan = { id: "replacement", publicReference: "replacement-ref", displayName: "Replacement", fullDescription: "Replacement terms", status: "ACTIVE", priceAmount: new Prisma.Decimal(75), currency: "ZAR", billingInterval: "MONTH", billingIntervalCount: 1, contractTermType: "ROLLING_MONTH_TO_MONTH", taxTreatment: "NONE", includedTaxAmount: null, benefits: [], cancellationPolicyVersion: "c", renewalPolicyVersion: "r", dunningPolicyVersion: "d", entitlementPolicyVersion: "e", legalDocumentVersion: "l" };
  const terms = { plan: { reference: plan.publicReference, displayName: plan.displayName, description: plan.fullDescription, priceAmount: "75.00", currency: "ZAR", taxTreatment: "NONE", includedTaxAmount: null, billingInterval: "MONTH", billingIntervalCount: 1, contractTermType: "ROLLING_MONTH_TO_MONTH" }, benefits: [], policies: { cancellation: "c", renewal: "r", dunning: "d", entitlement: "e", legal: "l" }, total: "75.00", taxAmount: "0.00", subtotal: "75.00" };
  const change = { effectiveAt: nextCycle.periodStart, targetPlanVersion: plan, customerAcknowledgedAt: new Date(), commercialFingerprint: createHash("sha256").update(JSON.stringify(["contract", plan.id, nextCycle.periodStart.toISOString(), terms])).digest("hex") };
  nextCycle.amountDue = new Prisma.Decimal("75");
  tx.subscriptionContractChange.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([change]);
  tx.subscriptionInvoice.upsert.mockImplementation(async ({ create }) => {
    const invoice = create as { total: string; subtotal: string; taxAmount: string };
    return { ...invoice, total: new Prisma.Decimal(invoice.total), taxAmount: new Prisma.Decimal(invoice.taxAmount), subtotal: new Prisma.Decimal(invoice.subtotal) };
  });
  expect(await repository.settleAndActivatePaidInvoice(input)).toEqual({ outcome: "ACTIVATED" });
  expect(tx.subscriptionInvoice.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ total: "75.00", planSnapshot: terms.plan, benefitSnapshot: [] }) }));
  expect(tx.subscriptionContract.update.mock.calls[0][0].data).not.toHaveProperty("planVersionId");
  expect(tx.subscriptionContractChange.update).not.toHaveBeenCalled();
});

it("rotates the recurring credential only through the exact scheduled hosted replacement", async () => {
  const { repository, tx, input, authority, invoice, payment } = fixture();
  const { createHash } = await import("node:crypto");
  const { replacementEmailHash } = await import("@/lib/subscriptions/subscription-card-replacement.service");
  Object.assign(authority, { mode: "PLATFORM_SCHEDULED_TOKEN", version: 4, providerTokenFingerprint: "old-fingerprint", providerTokenReferenceEncrypted: "prior-sealed" });
  Object.assign(invoice, { dueAt: invoice.billingCycle.periodStart });
  invoice.billingCycle.cycleNumber = 2;
  Object.assign(tx.subscriptionBillingCycle, { findUniqueOrThrow: vi.fn().mockResolvedValue({ periodStart: new Date("2029-12-01") }) });
  const marker = { type: "SUBSCRIPTION_CARD_REPLACEMENT", changeId: "change", contractId: "contract", invoiceId: "invoice", authorityId: "authority", authorityVersion: 4, emailHash: replacementEmailHash("payer@example.test") };
  Object.assign(payment.successfulAttempt, { requestSnapshot: marker });
  const change = { id: "change", contractId: "contract", changeType: "PAYMENT_AUTHORITY_CHANGE", status: "SCHEDULED", effectiveAt: invoice.billingCycle.periodStart, customerAcknowledgedAt: new Date(), commercialFingerprint: createHash("sha256").update(JSON.stringify(["contract","payer","invoice","10.00","ZAR",invoice.billingCycle.periodStart.toISOString()])).digest("hex") };
  Object.assign(tx.subscriptionContractChange, { findUnique: vi.fn().mockResolvedValue(change) });
  tx.subscriptionContractChange.findFirst.mockResolvedValue({ id:"change" });
  const credential = { authorityId: "authority", priorSealed: "prior-sealed", sealed: "replacement-sealed", fingerprint: "new-fingerprint" };
  expect(await repository.settleAndActivatePaidInvoice({ ...input, verifiedAuthority: credential })).toEqual({ outcome:"RECONCILIATION_REQUIRED" });
  expect(tx.subscriptionPaymentAuthority.update).not.toHaveBeenCalled();
  expect(await repository.settleAndActivatePaidInvoice({ ...input, verifiedAuthority: { ...credential, replacementChangeId: "change" } })).toEqual({ outcome:"ACTIVATED" });
  expect(tx.subscriptionPaymentAuthority.update).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({providerTokenReferenceEncrypted:"replacement-sealed",providerTokenFingerprint:"new-fingerprint"})}));
  expect(tx.subscriptionContractChange.update).toHaveBeenCalledWith({where:{id:"change"},data:{status:"APPLIED",appliedAt:expect.any(Date)}});
});
