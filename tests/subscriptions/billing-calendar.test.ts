import { describe, it, expect, vi } from "vitest";
import { nextMonthlyBillingBoundary } from "@/lib/subscriptions/billing-calendar";
import { processSubscriptionRenewal } from "@/lib/subscriptions/subscription-renewal.service";
import type { SubscriptionRenewalRepository } from "@/lib/subscriptions/subscription-renewal.service";
import type { RecurringPaymentProvider } from "@/lib/subscriptions/providers/recurring-payment-provider";

describe("monthly subscription calendar and uncertain debit recovery", () => {
  it("clamps February and restores the original monthly billing anchor", () => {
    const february = nextMonthlyBillingBoundary(new Date("2027-01-31T13:25:00.221Z"));
    expect(february.toISOString()).toBe("2027-02-28T13:25:00.221Z");
    expect(nextMonthlyBillingBoundary(february, 31).toISOString()).toBe("2027-03-31T13:25:00.221Z");
    expect(nextMonthlyBillingBoundary(new Date("2028-01-31T00:00:00Z")).toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  function fixture(status: "PENDING" | "PAYMENT_PENDING") {
    const charge = vi.fn(async () => { throw new Error("sensitive remote response"); });
    const pending = vi.fn();
    const reconcile = vi.fn();
    const failed = vi.fn();
    const repo: SubscriptionRenewalRepository = {
      lockRenewalJob: async () => ({ status, authorityReference: "authority", invoiceReference: "invoice", paymentReference: "payment", amount: "500.00", currency: "ZAR" }),
      markPaymentPending: pending, markUnknownOutcomeForReconciliation: reconcile, markDefinitiveFailure: failed,
    };
    const provider = { chargeBillingCycle: charge } as unknown as RecurringPaymentProvider;
    return { repo, provider, charge, reconcile, pending, failed };
  }

  it("never charges a pending attempt a second time", async () => {
    const f = fixture("PAYMENT_PENDING");
    expect(await processSubscriptionRenewal(f.repo, f.provider, { operationId: "repeat", testApproval: { approved: true } })).toEqual({ outcome: "PAYMENT_PENDING" });
    expect(f.charge).not.toHaveBeenCalled();
  });

  it("reconciles a transport exception without retaining provider response data", async () => {
    const f = fixture("PENDING");
    expect(await processSubscriptionRenewal(f.repo, f.provider, { operationId: "once", testApproval: { approved: true } })).toEqual({ outcome: "RECONCILIATION_REQUIRED" });
    expect(f.reconcile).toHaveBeenCalledWith("once", { reason: "PROVIDER_OUTCOME_UNKNOWN" });
    expect(f.failed).not.toHaveBeenCalled();
  });
});
