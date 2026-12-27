import { resolveRequiredDomainPayload } from "@/lib/notifications/required-domain-payload";
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { currentRequiredSourceRecipient } from "@/lib/notifications/current-source-recipient";
import { requiredDomainDefinition } from "@/lib/notifications/required-domain-definitions";
import { initialStoreReadinessNoticeOperationId, recordStoreInitialReadinessNoticeInTx, recordStoreReadinessLossInTx, resolveStoreReadinessNoticePayload, storeReadinessNoticeOperationId } from "@/lib/notifications/store-readiness-notice";

const { alert } = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ recordAdminAlertIntentInTx: alert }));
const toDb = (value: unknown) => value as Prisma.TransactionClient;
const operationId = storeReadinessNoticeOperationId("store-1", 7);
const intent = { aggregateReference: "store-1", operationId, safePayload: { ownerUserId: "owner", projectionVersion: 7, reason: "Collection address changed", email: "wrong@example.test" } };

describe("store readiness notification", () => {
  it("writes the existing admin alert and a deduplicated owner intent in the same transaction", async () => {
    const createMany = vi.fn();
    const db = toDb({ notificationEventIntent: { createMany } });
    await recordStoreReadinessLossInTx(db, { storeId: "store-1", ownerUserId: "owner", projectionVersion: 7, reasons: ["Collection address changed"] });
    expect(alert).toHaveBeenCalledWith(db, expect.objectContaining({ eventType: "STORE_READINESS_BLOCKER", aggregateReference: operationId, adminPath: "/admin/stores/store-1/readiness" }));
    expect(createMany).toHaveBeenCalledWith({ skipDuplicates: true, data: [{ sourceAuthority: "STORE_READINESS", eventType: "STORE_CHECKOUT_READINESS_LOST", aggregateReference: "store-1", operationId, safePayload: { ownerUserId: "owner", projectionVersion: 7, reason: "Collection address changed" } }] });
  });
  it("deduplicates the initial incomplete notice independently of later projection versions", async () => {
    alert.mockClear();
    const createMany = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const db = toDb({ notificationEventIntent: { createMany } });
    const input = { storeId: "store-1", ownerUserId: "owner", projectionVersion: 1, reasons: ["Collection address missing"] };
    await recordStoreInitialReadinessNoticeInTx(db, input);
    await recordStoreInitialReadinessNoticeInTx(db, { ...input, projectionVersion: 8 });
    const op = initialStoreReadinessNoticeOperationId(input.storeId, input.ownerUserId);
    expect(createMany.mock.calls.map(args => args[0].data[0].operationId)).toEqual([op, op]);
    expect(alert).toHaveBeenCalledOnce();
    expect(await resolveStoreReadinessNoticePayload(toDb({
      storefrontStoreDocument: { findUnique: vi.fn().mockResolvedValue({ projectionVersion: 8, store: { ownerUserId: "owner", isQaAcceptance: false, name: "Tea Store" } }) },
    }), { aggregateReference: input.storeId, operationId: op, safePayload: { ownerUserId: input.ownerUserId, projectionVersion: 1, reason: input.reasons[0] } }))
      .toEqual({ storeOwnerUserId: "owner", storeName: "Tea Store", reason: "Collection address missing" });
  });
  it("still alerts administrators when there is no owning account", async () => {
    const createMany = vi.fn();
    await recordStoreReadinessLossInTx(toDb({ notificationEventIntent: { createMany } }), { storeId: "orphan", ownerUserId: null, projectionVersion: 2, reasons: [] });
    expect(createMany).not.toHaveBeenCalled();
  });
  it("resolves only the original, still-current owner and ignores untrusted destination fields", async () => {
    const findUnique = vi.fn().mockResolvedValue({ projectionVersion: 8, store: { ownerUserId: "owner", isQaAcceptance: false, name: "Tea Store" } });
    expect(await resolveStoreReadinessNoticePayload(toDb({ storefrontStoreDocument: { findUnique } }), intent)).toEqual({ storeOwnerUserId: "owner", storeName: "Tea Store", reason: "Collection address changed" });
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { storeId: "store-1" } }));
  });
  it.each([null, { projectionVersion: 6, store: { ownerUserId: "owner", isQaAcceptance: false } }, { projectionVersion: 7, store: { ownerUserId: "new-owner", isQaAcceptance: false } }, { projectionVersion: 7, store: { ownerUserId: "owner", isQaAcceptance: true } }])("rejects incorrect current source %j", async projection => {
    await expect(resolveStoreReadinessNoticePayload(toDb({ storefrontStoreDocument: { findUnique: vi.fn().mockResolvedValue(projection) } }), intent)).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_SOURCE_EVIDENCE_INVALID" });
  });
  it("is connected to the reviewed notification route and rechecks recipients at delivery", async () => {
    const source = { ...intent, sourceAuthority: "STORE_READINESS", eventType: "STORE_CHECKOUT_READINESS_LOST" };
    const definition = requiredDomainDefinition(source.sourceAuthority, source.eventType);
    expect(definition).toMatchObject({ recipientPolicyKey: "CLIENT_VENDOR_ORDER_OWNER", subject: "STORE_OWNER", actionRoute: "/store/get-started", variables: ["storeName", "reason"] });
    const projection = vi.fn().mockResolvedValue({ projectionVersion: 8, store: { ownerUserId: "owner", isQaAcceptance: false, name: "Tea Store" } });
    const db = toDb({
      notificationSourceReceipt: { findUnique: vi.fn().mockResolvedValue({ sourceAuthority: source.sourceAuthority, sourceEventType: source.eventType, sourceEventId: source.operationId, aggregateReference: source.aggregateReference }) },
      notificationEventIntent: { findUnique: vi.fn().mockResolvedValue(source) },
      storefrontStoreDocument: { findUnique: projection },
    });
    expect(await currentRequiredSourceRecipient(db, "receipt", "owner")).toBe(true);
    expect(await currentRequiredSourceRecipient(db, "receipt", "wrong-owner")).toBe(false);
    projection.mockResolvedValue({ projectionVersion: 8, store: { ownerUserId: "new-owner", isQaAcceptance: false, name: "Tea Store" } });
    expect(await currentRequiredSourceRecipient(db, "receipt", "owner")).toBe(false);
  });
  it("sends the verified owner directly to setup for the store that raised the alert", async () => {
    const db = toDb({ storefrontStoreDocument: { findUnique: vi.fn().mockResolvedValue({
      projectionVersion: 7, store: { ownerUserId: "owner", isQaAcceptance: false, name: "Tea Store" },
    }) } });
    expect(await resolveRequiredDomainPayload(db, {
      ...intent, sourceAuthority: "STORE_READINESS", eventType: "STORE_CHECKOUT_READINESS_LOST",
      safePayload: { ...intent.safePayload, storeActionRoute: "/store/get-started?storeId=other" },
    })).toMatchObject({ storeOwnerUserId: "owner", storeActionRoute: "/store/get-started?storeId=store-1" });
  });
  it("rejects an inconsistent operation reference before any tenant read", async () => {
    const findUnique = vi.fn();
    await expect(resolveStoreReadinessNoticePayload(toDb({ storefrontStoreDocument: { findUnique } }), { ...intent, operationId: "other" })).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_SOURCE_EVIDENCE_INVALID" });
    expect(findUnique).not.toHaveBeenCalled();
  });
});
