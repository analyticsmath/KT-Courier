import { describe, expect, it, vi } from "vitest";
import { getOperationsBacklogSnapshot, readOperationsBacklogs } from "@/lib/services/operations-backlog.service";
const aggregates = vi.hoisted(() => Object.fromEntries([
  "order", "paymentVerifiedEventConsumerReceipt", "cashOnDelivery", "notificationDelivery",
  "storefrontProjectionCase", "privacyRequest", "reportJob", "subscriptionRenewalJob", "promoterEarning",
].map(name => [name, vi.fn()])));
vi.mock("@/lib/db/prisma", () => ({ prisma: Object.fromEntries(Object.entries(aggregates).map(([name, aggregate]) => [name, { aggregate }])) }));

describe("protected operations backlog evidence", () => {
  const now = new Date("2026-12-23T01:00:00Z");
  const definition = (id: string, value: { count: number; oldestAt: Date | null } | Error) => ({
    id, label: id, description: "aggregate evidence", attentionAfterSeconds: 600,
    query: async () => { if (value instanceof Error) throw value; return value; },
  });
  it("distinguishes no matching work, recent work, overdue work and unavailable evidence", async () => {
    const rows = await readOperationsBacklogs([
      definition("clear", { count: 0, oldestAt: null }),
      definition("pending", { count: 2, oldestAt: new Date(now.getTime() - 120_000) }),
      definition("attention", { count: 1, oldestAt: new Date(now.getTime() - 600_000) }),
      definition("unavailable", new Error("sensitive database details")),
      definition("incomplete", { count: 1, oldestAt: null }),
    ], now);
    expect(rows.map(row => [row.id, row.state, row.count, row.oldestAgeSeconds])).toEqual([
      ["clear", "CLEAR", 0, null], ["pending", "PENDING", 2, 120], ["attention", "ATTENTION", 1, 600],
      ["unavailable", "UNAVAILABLE", null, null], ["incomplete", "UNAVAILABLE", null, null],
    ]);
    expect(JSON.stringify(rows)).not.toContain("sensitive database details");
  });
  it("uses bounded aggregate selections for every source and preserves independent query failures", async () => {
    for (const aggregate of Object.values(aggregates)) aggregate.mockReset().mockResolvedValue({ _count: { _all: 0 }, _min: {} });
    aggregates.privacyRequest.mockResolvedValue({ _count: { _all: 2 }, _min: { deadlineAt: new Date(now.getTime() - 3_600_000) } });
    aggregates.notificationDelivery.mockRejectedValue(new Error("unavailable"));
    const result = await getOperationsBacklogSnapshot(now);
    expect(result.observedAt).toBe(now.toISOString());
    expect(result.rows).toHaveLength(11);
    expect(result.rows.find(row => row.id === "privacy")).toMatchObject({ count: 2, oldestAgeSeconds: 3600, state: "ATTENTION" });
    expect(result.rows.find(row => row.id === "notifications")).toMatchObject({ count: null, state: "UNAVAILABLE" });
    expect(aggregates.order).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ isQaAcceptance: false, OR: expect.any(Array) }), _count: { _all: true }, _min: { updatedAt: true } }));
    expect(aggregates.cashOnDelivery).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ isQaAcceptance: false, OR: expect.any(Array) }) }));
    expect(aggregates.privacyRequest).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ deadlineAt: { lte: now }, status: expect.objectContaining({ notIn: expect.arrayContaining(["COMPLETED", "CANCELLED"]) }) }) }));
    for (const aggregate of Object.values(aggregates)) expect(aggregate).toHaveBeenCalled();
  });
});
