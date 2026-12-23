import { describe, expect, it, vi } from "vitest";
import {
  mergeClusterProcessorHeartbeats, productionProcessors, resolveRoleScopedProcessors,
  type WorkerProcessorHeartbeatSnapshot,
} from "@/lib/processors/production-loop";
import { scanUnassignedCourierOrdersBatch } from "@/lib/services/unassigned-order-escalation.service";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), alert: vi.fn(), readiness: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  order: { findMany: mocks.findMany },
  systemSetting: { findUnique: mocks.findUnique, upsert: mocks.upsert },
} }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ dispatchAdminAlertsForEvent: mocks.alert }));
vi.mock("@/lib/services/courier-payment-readiness.service", () => ({ listCourierPaymentReadiness: mocks.readiness }));

const now = new Date("2026-12-20T08:00:00Z");
const webhook = "apply-paystack-webhook-events";
function snapshot(role: "CORE" | "STOREFRONT_AND_CATALOG", ageMs: number): WorkerProcessorHeartbeatSnapshot {
  return {
    workerId: role, role, observedAt: new Date(+now - ageMs).toISOString(), healthy: true,
    releaseSha: null, readinessBlockers: [], activationGatedProcessors: [],
    processors: productionProcessors.map(name => ({
      name, covered: role === "CORE" || name !== webhook,
      status: "IDLE", itemsCompleted: 0, itemsRetried: 0,
      activationState: "ACTIVE", blockerCode: null, lastSuccessAt: null,
    })),
  };
}

describe("worker coverage", () => {
  it("fails over when the aggregate stays fresh but the webhook worker stops, then hands back", () => {
    const peer = snapshot("STOREFRONT_AND_CATALOG", 0);
    for (const age of [121000, 5000]) {
      const core = snapshot("CORE", age);
      const clusterHeartbeat = mergeClusterProcessorHeartbeats({
        workerSnapshot: peer, existingClusterHeartbeat: { workers: { CORE: core } }, totalRegistered: productionProcessors.length,
      });
      const jobs = resolveRoleScopedProcessors({ env: { KT_PROCESSOR_ROLE: peer.role }, clusterHeartbeat, now });
      expect(jobs.has(webhook)).toBe(age > 120000);
    }
  });
  it("never counts a skipped job as a healthy empty queue", () => {
    const result = mergeClusterProcessorHeartbeats({
      workerSnapshot: snapshot("STOREFRONT_AND_CATALOG", 0), totalRegistered: productionProcessors.length,
    });
    expect(result.processors.find(p => p.name === webhook)?.status).toBe("FAILED");
    expect(result.healthy).toBe(false);
  });
});

it("advances past unpaid pages, breaks timestamp ties, wraps, and never mutates during previews", async () => {
  const at = new Date(+now - 3600000);
  const orders = ["a", "b", "c"].map(id => ({ id, orderNumber: id, updatedAt: at, status: "CONFIRMED" }));
  mocks.findMany.mockResolvedValueOnce(orders).mockResolvedValueOnce(orders).mockResolvedValueOnce(orders.slice(2));
  const cursor = { at: at.toISOString(), id: "b" };
  mocks.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ value: cursor });
  mocks.readiness.mockResolvedValue(new Map([["c", { dispatchEligible: true }]]));
  const scan = (mode: "APPLY" | "DRY_RUN") => scanUnassignedCourierOrdersBatch({ mode, batchSize: 2, now });
  await scan("DRY_RUN");
  expect(mocks.upsert).not.toHaveBeenCalled();
  expect((await scan("APPLY")).itemsEligible).toBe(0);
  expect(mocks.upsert.mock.calls[0][0].update.value).toEqual(cursor);
  expect((await scan("APPLY")).escalatedCount).toBe(1);
  expect(mocks.findMany.mock.calls[2][0].where).toMatchObject({
    isQaAcceptance: false, AND: [{ OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] }, { OR: [{ updatedAt: { gt: at } }, { updatedAt: at, id: { gt: "b" } }] }],
  });
  expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ relatedOrderId: "c" }));
  expect(mocks.upsert.mock.calls[1][0].update.value).toEqual({});
});
