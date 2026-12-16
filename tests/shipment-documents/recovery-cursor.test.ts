import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({
  order: { findMany: vi.fn(), findFirst: vi.fn() },
  systemSetting: { findUnique: vi.fn(), upsert: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));
const issue = vi.hoisted(() => vi.fn());
const alert = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/shipment-documents/service", () => ({ issueShipmentDocumentInTx: issue }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ dispatchAdminAlertsForEvent: alert }));
import { recoverMissingParcelDocumentsBatch } from "@/lib/shipment-documents/recovery";

describe("durable fair waybill/POD recovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    alert.mockResolvedValue(undefined);
    db.systemSetting.findUnique.mockResolvedValue(null);
    db.systemSetting.upsert.mockResolvedValue({});
    db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
    db.order.findFirst.mockResolvedValue({ id: "old-order" });
  });

  it("advances past a blocked old waybill so the next genuine order can recover", async () => {
    db.order.findMany.mockResolvedValueOnce([{ id: "old-order", orderNumber: "KT-1", status: "CONFIRMED", shipmentDocuments: [], proofOfDelivery: null }]);
    issue.mockRejectedValueOnce(new Error("issuer review required"));
    await expect(recoverMissingParcelDocumentsBatch({ mode: "APPLY", batchSize: 1 })).resolves.toMatchObject({ itemsRetried: 1 });
    expect(db.systemSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "old-order" } }));

    db.systemSetting.findUnique.mockResolvedValueOnce({ value: "old-order" });
    db.order.findMany.mockResolvedValueOnce([{ id: "later-order", orderNumber: "KT-2", status: "CONFIRMED", shipmentDocuments: [], proofOfDelivery: null }]);
    issue.mockResolvedValueOnce({ created: true });
    await expect(recoverMissingParcelDocumentsBatch({ mode: "APPLY", batchSize: 1 })).resolves.toMatchObject({ itemsCompleted: 1 });
    expect(db.order.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { gt: "old-order" } }) }));
    expect(issue).toHaveBeenLastCalledWith(db, expect.objectContaining({ orderId: "later-order", type: "WAYBILL" }));
  });

  it("wraps at the end and does not advance the cursor in dry run", async () => {
    db.systemSetting.findUnique.mockResolvedValue({ value: "last-order" });
    db.order.findMany.mockResolvedValue([]);
    await recoverMissingParcelDocumentsBatch({ mode: "DRY_RUN", batchSize: 1 });
    expect(db.systemSetting.upsert).not.toHaveBeenCalled();
    await recoverMissingParcelDocumentsBatch({ mode: "APPLY", batchSize: 1 });
    expect(db.systemSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "" } }));
  });
});
