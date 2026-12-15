import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeterministicRefundProviderAdapter } from "@/lib/refunds/providers/refund-provider-adapter";
import { RefundProviderRegistry, createProductionRefundProviderRegistry } from "@/lib/refunds/providers/refund-provider-registry";

const mocks = vi.hoisted(() => ({
  paymentRefund: { findUnique: vi.fn() },
  refundExecutionAttempt: { findUnique: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: mocks }));

import { startProviderRefund } from "@/lib/services/refund-provider-execution.service";
import { pollAndApplyRefundProviderStatus, queryRefundProviderStatus } from "@/lib/services/refund-reconciliation.service";

const operationId = "00000000-0000-4000-8000-000000000001";
const assertProductionReady = () => undefined;

describe("PayFast external refund retirement", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects a legacy adapter even if a caller supplies an implementation", () => {
    const legacy = new DeterministicRefundProviderAdapter("PAYFAST", { status: "UNKNOWN", definitive: false });
    expect(() => new RefundProviderRegistry([legacy])).toThrow(/configuration is invalid/i);
    expect(() => createProductionRefundProviderRegistry().getAdapter("PAYFAST")).toThrow(/permanently retired/i);
    expect(createProductionRefundProviderRegistry().getAdapter("PAYSTACK").code).toBe("PAYSTACK");
  });

  it("rejects a historical payment before reserving an external refund or selecting an adapter", async () => {
    const registry = new RefundProviderRegistry();
    const select = vi.spyOn(registry, "getAdapter");
    const payment = Object.freeze({ provider: "PAYFAST", publicReference: "pay_historical_reference" });
    mocks.paymentRefund.findUnique.mockResolvedValue({ payment });
    await expect(startProviderRefund({
      actorUserId: "admin", publicReference: "refund_historical", operationId,
    }, { assertProductionReady, registry })).rejects.toMatchObject({ code: "REFUND_PROVIDER_UNSUPPORTED" });
    expect(select).not.toHaveBeenCalled();
    expect(mocks.$transaction).not.toHaveBeenCalled();
    expect(payment.provider).toBe("PAYFAST");
  });

  it("does not poll a historical provider from the background reconciliation worker", async () => {
    const registry = new RefundProviderRegistry();
    const select = vi.spyOn(registry, "getAdapter");
    mocks.refundExecutionAttempt.findUnique.mockResolvedValue({
      provider: "PAYFAST", providerRefundId: "historical-refund-id", refund: { id: "refund" },
    });
    await expect(pollAndApplyRefundProviderStatus({ attemptId: "attempt" }, { assertProductionReady, registry }))
      .resolves.toMatchObject({ polled: false, applied: false });
    expect(select).not.toHaveBeenCalled();
    expect(mocks.$transaction).not.toHaveBeenCalled();
  });

  it("keeps unresolved historical refunds available for manual reconciliation without contacting PayFast", async () => {
    const registry = new RefundProviderRegistry();
    const select = vi.spyOn(registry, "getAdapter");
    const refund = {
      id: "refund", publicReference: "refund_historical", status: "RECONCILIATION_REQUIRED",
      currentAttempt: { id: "attempt", publicReference: "attempt_historical", status: "UNKNOWN", provider: "PAYFAST", providerRefundId: "historical-refund-id" },
    };
    mocks.paymentRefund.findUnique.mockResolvedValue(refund);
    mocks.$transaction.mockResolvedValue(undefined);
    await expect(queryRefundProviderStatus({ actorUserId: "admin", refundId: "refund", operationId }, {
      assertProductionReady, registry,
    })).resolves.toBe(refund);
    expect(select).not.toHaveBeenCalled();
    expect(mocks.$transaction).toHaveBeenCalledOnce();
    expect(refund.currentAttempt.provider).toBe("PAYFAST");
  });
});
