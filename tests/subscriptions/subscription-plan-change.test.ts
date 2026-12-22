import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import type { prisma } from "@/lib/db/prisma";
import { reviewSubscriptionPlanChange, scheduleSubscriptionPlanChange, scheduledPlanForPeriod, invoiceMatchesScheduledPlan } from "@/lib/subscriptions/subscription-plan-change.service";

const next = new Date("2099-02-01"), effective = new Date("2099-03-01");
const scope = { subjectType: "CUSTOMER", contractReference: "sub", actorUserId: "owner" } as const;
const policies = { cancellationPolicyVersion: "cancel-1", renewalPolicyVersion: "renew-1", dunningPolicyVersion: "dunning-1", entitlementPolicyVersion: "benefit-1", legalDocumentVersion: "legal-1" };
const target = { id: "plan-new", publicReference: "new-plan", versionNumber: 2, displayName: "New plan", fullDescription: "Updated benefits", status: "ACTIVE", currency: "ZAR", billingInterval: "MONTH", billingIntervalCount: 1, contractTermType: "ROLLING_MONTH_TO_MONTH", priceAmount: new Prisma.Decimal("75"), taxTreatment: "NONE", includedTaxAmount: null, benefits: [], ...policies };
function fixture() {
  const contract = { id: "contract", subjectType: "CUSTOMER", customerUserId: "owner", payerUserId: "owner", storeId: null, programId: "program", planVersionId: "plan-old", planVersion: policies, status: "ACTIVE", contractTermType: "ROLLING_MONTH_TO_MONTH", currentPeriodEnd: next, paidThroughAt: next, cancellationScheduledAt: null, version: 7, paymentAuthority: { mode: "PLATFORM_SCHEDULED_TOKEN", status: "ACTIVE" } };
  const tx = {
    $queryRaw: vi.fn(),
    subscriptionContract: { findUnique: vi.fn().mockResolvedValue(contract), update: vi.fn() },
    subscriptionBillingCycle: { findMany: vi.fn().mockResolvedValue([{ status: "SCHEDULED", periodStart: next, billingDate: next, periodEnd: effective, invoice: { status: "ISSUED", total: new Prisma.Decimal("50"), payment: null }, renewalJob: { status: "PENDING", attemptCount: 0 } }]) },
    subscriptionContractChange: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn(), create: vi.fn() },
    subscriptionPlanVersion: { findMany: vi.fn().mockResolvedValue([target]) },
    subscriptionOperationReceipt: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    subscriptionEventIntent: { create: vi.fn() },
  };
  return { tx, db: { $transaction: (run: (t: typeof tx) => unknown) => run(tx) } as unknown as typeof prisma };
}
const ready = async () => true;
describe("scheduled paid membership plan change (repository units)", () => {
  it("reviews the already-issued and replacement price, then schedules an immutable payer-authorized change", async () => {
    const { tx, db } = fixture();
    const review = await reviewSubscriptionPlanChange(scope, db, ready);
    expect(review).toMatchObject({ version: 7, effectiveAt: effective.toISOString(), nextBillingAt: next.toISOString(), nextAmount: "50.00", plans: [{ plan: { priceAmount: "75.00" } }] });
    const input = { operationId: "schedule-1", expectedVersion: 7, targetPlanReference: target.publicReference, fingerprint: review.plans[0].fingerprint, acknowledged: true } as const;
    expect(await scheduleSubscriptionPlanChange(scope, input, db, ready)).toMatchObject({ outcome: "SCHEDULED", evidence: { price: "75.00", nextAmount: "50.00" } });
    expect(tx.subscriptionContract.update).toHaveBeenCalledWith({ where: { id: "contract" }, data: { version: { increment: 1 } } });
    const change = tx.subscriptionContractChange.create.mock.calls[0][0].data;
    expect(change).toMatchObject({ targetPlanVersionId: target.id, effectiveAt: effective, status: "SCHEDULED", customerAcknowledgedAt: expect.any(Date) });
    tx.subscriptionContractChange.findMany.mockResolvedValue([{ ...change, targetPlanVersion: target }]);
    const replacement = await scheduledPlanForPeriod(tx as unknown as Prisma.TransactionClient, "contract", effective);
    expect(replacement?.terms.total).toBe("75.00");
    const validInvoice = { total: new Prisma.Decimal("75"), subtotal: new Prisma.Decimal("75"), taxAmount: new Prisma.Decimal(0), planSnapshot: replacement!.terms.plan, benefitSnapshot: [], legalDocumentVersion: policies.legalDocumentVersion };
    expect(invoiceMatchesScheduledPlan(validInvoice, replacement!)).toBe(true);
    expect(invoiceMatchesScheduledPlan({ ...validInvoice, total: new Prisma.Decimal("50") }, replacement!)).toBe(false);
    const receipt = tx.subscriptionOperationReceipt.create.mock.calls[0][0].data;
    tx.subscriptionOperationReceipt.findUnique.mockResolvedValue(receipt);
    expect(await scheduleSubscriptionPlanChange(scope, input, db, async () => false)).toMatchObject({ outcome: "REPLAY" });
    await expect(scheduleSubscriptionPlanChange(scope, { ...input, fingerprint: "other" }, db, ready)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
  });
  it("rejects cross-account access, mismatched policy, changed target evidence and lack of authority", async () => {
    const { db, tx } = fixture();
    await expect(reviewSubscriptionPlanChange({ ...scope, actorUserId: "foreign" }, db, ready)).rejects.toMatchObject({ code: "SUBSCRIPTION_ACCESS_DENIED" });
    await expect(reviewSubscriptionPlanChange(scope, db, async () => false)).rejects.toMatchObject({ code: "CONSOLIDATED_VALIDATION_NOT_APPROVED" });
    tx.subscriptionPlanVersion.findMany.mockResolvedValue([{ ...target, legalDocumentVersion: "other" }]);
    expect((await reviewSubscriptionPlanChange(scope, db, ready)).plans).toEqual([]);
    tx.subscriptionContractChange.findMany.mockResolvedValue([{ effectiveAt: effective, targetPlanVersion: target, customerAcknowledgedAt: new Date(), commercialFingerprint: "invalid" }]);
    await expect(scheduledPlanForPeriod(tx as unknown as Prisma.TransactionClient, "contract", effective)).rejects.toMatchObject({ code: "SUBSCRIPTION_RECONCILIATION_REQUIRED" });
    expect(tx.subscriptionContractChange.create).not.toHaveBeenCalled();
  });
});
