import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  paymentReconciliationCase: { findMany: vi.fn(async () => []) },
  paymentAttempt: { findMany: vi.fn(async () => []) },
  withdrawalPayoutAttempt: { findMany: vi.fn(async () => []) },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
import { PROCESSOR_HANDLERS } from "@/lib/processors/processor-service";

describe("bounded payment and withdrawal reconciliation processor scans", () => {
  it.each(["scan-payment-reconciliation", "scan-withdrawal-reconciliation"] as const)(
    "%s respects batch size in stable chronological order",
    async (name) => {
      vi.clearAllMocks();
      const outcome = await PROCESSOR_HANDLERS[name]({
        mode: "DRY_RUN",
        batchSize: 7,
        operationId: "audit-bounded-financial-scan",
      });
      expect(outcome.itemsExamined).toBe(0);
      expect(outcome.itemsCompleted).toBe(0);
      if (name === "scan-payment-reconciliation") {
        expect(db.paymentAttempt.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ provider: "PAYSTACK" }),
        }));
        expect(db.paymentReconciliationCase.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ provider: "PAYSTACK" }),
          take: 7, orderBy: [{ lastObservedAt: "asc" }, { id: "asc" }],
        }));
      }
      const findMany = name === "scan-payment-reconciliation"
        ? db.paymentAttempt.findMany
        : db.withdrawalPayoutAttempt.findMany;
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
        take: 7,
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      }));
    },
  );
});

it("requires management permission and a single lease for scans that can post financial changes", async () => {
  const { getRegisteredProcessor } = await import("@/lib/processors/processor-registry");
  const { PERMISSIONS } = await import("@/lib/auth/permission-keys");
  expect(getRegisteredProcessor("scan-payment-reconciliation")?.requiredPermission)
    .toBe(PERMISSIONS.PAYMENT_RECONCILIATION_MANAGE);
  for (const name of ["scan-payment-reconciliation", "scan-withdrawal-reconciliation", "scan-refund-reconciliation"]) {
    expect(getRegisteredProcessor(name)).toMatchObject({
      classification: "SINGLETON_MUTATING_PROCESSOR", leaseRequired: true,
    });
  }
});
