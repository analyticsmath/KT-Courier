import { expect, it, vi } from "vitest";
import { createPrismaSubscriptionRenewalLifecycleRepository } from "@/lib/subscriptions/subscription-renewal-lifecycle.service";

it("does not create another invoice when the latest cycle has not started", async () => {
  const create = vi.fn(async () => ({ id: "next", publicReference: "next" }));
  const tx = { $queryRaw: vi.fn(), subscriptionContract: { findUnique: vi.fn(async () => ({ id: "contract", status: "ACTIVE", billingCycles: [{ cycleNumber: 2, periodStart: new Date("2030-02-01"), periodEnd: new Date("2030-03-01"), invoice: {} }] })) }, subscriptionBillingCycle: { findUnique: vi.fn(), create }, subscriptionInvoice: { create: vi.fn(async () => ({ publicReference: "invoice" })) } };
  const database = { $transaction: async (fn: (client: unknown) => Promise<unknown>) => fn(tx) };
  const result = await createPrismaSubscriptionRenewalLifecycleRepository(database).createNextCycle({ contractReference: "contract", operationId: "op", at: new Date("2030-01-15") });
  expect(result.outcome).toBe("NOT_DUE");
  expect(create).not.toHaveBeenCalled();
});

function renewalFixture() {
  const periodStart = new Date("2030-02-01");
  const billingDate = new Date(periodStart);
  const prior = { id: "prior", publicReference: "scheduled", status: "SCHEDULED", cycleNumber: 2, periodStart, periodEnd: new Date("2030-03-01"), billingDate, currency: "ZAR", amountDue: "10.00", invoice: null };
  const paidInvoice = { id: "paid-invoice", status: "PAID", payerUserId: "payer", currency: "ZAR", subtotal: "9.00", taxAmount: "1.00", total: "10.00", planSnapshot: { price: "10.00" }, benefitSnapshot: [], supplierSnapshot: {}, legalDocumentVersion: "v1" };
  const paid = { cycleNumber: 1, status: "PAID", periodStart: new Date("2030-01-01"), periodEnd: periodStart, invoice: paidInvoice, settlement: { status: "SETTLED", invoiceId: paidInvoice.id } };
  const contract = { id: "contract", status: "ACTIVE", payerUserId: "payer", contractedPrice: "10.00", billingCycles: [prior] };
  const tx = { $queryRaw: vi.fn(), subscriptionContract: { findUnique: vi.fn(async () => contract) }, subscriptionContractChange: { findMany: vi.fn().mockResolvedValue([]) }, subscriptionBillingCycle: { findUnique: vi.fn(async () => paid), create: vi.fn() }, subscriptionInvoice: { create: vi.fn(), upsert: vi.fn(async () => ({ publicReference: "recovered" })) } };
  const database = { $transaction: async (fn: (client: unknown) => Promise<unknown>) => fn(tx) };
  const repository = createPrismaSubscriptionRenewalLifecycleRepository(database);
  return { repository, tx, contract, prior, paid, input: { contractReference: "contract", operationId: "op", at: new Date("2030-01-20") } };
}

it("repairs a missing future invoice using the exact prior paid settlement without creating another cycle", async () => {
  const { repository, tx, input } = renewalFixture();
  expect(await repository.createNextCycle(input)).toEqual({ outcome: "CREATED", billingCycleReference: "scheduled", invoiceReference: "recovered" });
  expect(tx.subscriptionInvoice.upsert).toHaveBeenCalledWith(expect.objectContaining({
    where: { billingCycleId: "prior" },
    create: expect.objectContaining({ total: "10.00", taxAmount: "1.00", payerUserId: "payer", status: "ISSUED", dueAt: new Date("2030-02-01") }),
    update: {},
  }));
  expect(tx.subscriptionBillingCycle.create).not.toHaveBeenCalled();
});

it("does not manufacture a missing invoice at or after billing time, or without settlement", async () => {
  const fixture = renewalFixture();
  expect((await fixture.repository.createNextCycle({ ...fixture.input, at: fixture.prior.billingDate })).outcome).toBe("RECONCILIATION_REQUIRED");
  fixture.paid.settlement.status = "REVERSED";
  expect((await fixture.repository.createNextCycle(fixture.input)).outcome).toBe("RECONCILIATION_REQUIRED");
  expect(fixture.tx.subscriptionInvoice.upsert).not.toHaveBeenCalled();
});

it("does not manufacture another cycle behind an unpaid invoice", async () => {
  const fixture = renewalFixture();
  fixture.tx.subscriptionContract.findUnique.mockResolvedValueOnce({ ...fixture.contract, billingCycles: [{ ...fixture.prior, periodStart: new Date("2030-01-01"), invoice: { status: "ISSUED" } }] } as unknown as typeof fixture.contract);
  expect((await fixture.repository.createNextCycle(fixture.input)).outcome).toBe("RECONCILIATION_REQUIRED");
  expect(fixture.tx.subscriptionInvoice.create).not.toHaveBeenCalled();
  expect(fixture.tx.subscriptionBillingCycle.create).not.toHaveBeenCalled();
});
