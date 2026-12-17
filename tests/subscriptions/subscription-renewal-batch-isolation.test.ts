import { expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({
  subscriptionContract: { findMany: vi.fn(), findUnique: vi.fn() },
  subscriptionReconciliationCase: { upsert: vi.fn() },
  subscriptionBillingCycle: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));
const cancel = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/subscriptions/production-lock", () => ({
  resolveSubscriptionsGovernedReady: vi.fn().mockResolvedValue(true),
  assertSubscriptionsProductionReady: vi.fn(),
  canStartSubscriptionCheckout: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/subscriptions/subscription-cancellation.service", () => ({ applySubscriptionCancellation: cancel }));
vi.mock("@/lib/subscriptions/prisma-subscription-lifecycle.repository", () => ({ createPrismaSubscriptionCancellationRepository: vi.fn() }));
import { runSubscriptionRenewalBatch } from "@/lib/subscriptions/subscription-renewal-batch";

it("isolates a malformed historical contract and continues other cancellations", async () => {
  db.subscriptionContract.findMany.mockResolvedValue([{ id: "old", publicReference: "OLD" }, { id: "valid", publicReference: "VALID" }]);
  db.subscriptionContract.findUnique.mockResolvedValue({ status: "CANCELLATION_SCHEDULED" });
  db.$transaction.mockImplementation(fn => fn(db));
  db.subscriptionBillingCycle.findMany.mockResolvedValue([]);
  cancel.mockRejectedValueOnce(new Error("Malformed historical authority")).mockResolvedValueOnce({ outcome: "CANCELLED" });
  const result = await runSubscriptionRenewalBatch();
  expect(result).toMatchObject({ examined: 0, failed: 0, cancellationsExamined: 2, cancellationFailures: 0, cancellationReconciliations: 1 });
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(db.subscriptionReconciliationCase.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { caseKey: "subscription-effective-cancel:old" } }));
  expect(db.subscriptionBillingCycle.findMany).toHaveBeenCalled();
  expect(db.subscriptionContract.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ reconciliationCases: { none: { caseKey: { startsWith: "subscription-effective-cancel:" }, status: { in: ["OPEN", "MONITORING"] } } } }) }));
});
