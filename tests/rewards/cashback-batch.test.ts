import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ scan: vi.fn(), reconcile: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $queryRaw: mocks.scan } }));
vi.mock("@/lib/rewards/cashback.service", () => ({ reconcileCustomerCashback: mocks.reconcile }));
import { runCashbackBatch } from "@/lib/rewards/cashback-batch";

describe("bounded cashback reconciliation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.scan.mockResolvedValue([{ customerId: "private-a", paymentId: "p-1" }, { customerId: "private-b", paymentId: "p-2" }]);
  });
  it("rejects unbounded or invalid work", async () => {
    for (const batchSize of [0, -1, Infinity, 201, 1.1]) await expect(runCashbackBatch({ mode: "APPLY", batchSize })).rejects.toThrow();
    await expect(runCashbackBatch({ mode: "OTHER" as never, batchSize: 1 })).rejects.toThrow();
    expect(mocks.scan).not.toHaveBeenCalled();
  });
  it("dry run is read only and enforces commercial and delivery filters", async () => {
    const result = await runCashbackBatch({ mode: "DRY_RUN", batchSize: 12 });
    expect(result).toMatchObject({ itemsExamined: 2, itemsClaimed: 0, itemsCompleted: 0 });
    expect(mocks.reconcile).not.toHaveBeenCalled();
    const [query] = mocks.scan.mock.calls[0];
    expect(query.values).toContain(12);
    for (const filter of ['p."paidAt"', 'pa."providerEnvironment"=\'PRODUCTION\'', 'NOT p."isQaAcceptance"', 'NOT mc."isQaAcceptance"', 's."derivedStatus"<>\'DELIVERED\'', 'c."status"<>\'RECONCILED\'', 'p."userId"=u."id"']) expect(query.sql).toContain(filter);
  });
  it("isolates failed evidence and returns no private details", async () => {
    mocks.reconcile.mockRejectedValueOnce(new Error("private-source-data")).mockResolvedValueOnce("AWARDED");
    const result = await runCashbackBatch({ mode: "APPLY", batchSize: 12 });
    expect(result).toMatchObject({ itemsExamined: 2, itemsCompleted: 1, itemsRetried: 1 });
    expect(result.safeSummary).not.toContain("private");
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, "private-b", "p-2");
  });
});
