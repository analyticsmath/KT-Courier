import { beforeEach, describe, expect, it, vi } from "vitest";
import { PrivateMediaService } from "@/lib/private-media/private-media.service";
import type { PrivateMediaStorageAdapter } from "@/lib/private-media/private-media-storage";

const mocks = vi.hoisted(() => ({
  find: vi.fn(), update: vi.fn(), claim: vi.fn(), lock: vi.fn(), user: vi.fn(), tx: vi.fn(), cash: vi.fn(), remittance: vi.fn(), holds: vi.fn(), permission: vi.fn(), remove: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  privateMediaObject: { findUnique: mocks.find, update: mocks.update },
  driverCashDeposit: { findFirst: mocks.cash }, driverCashRemittanceBatch: { findFirst: mocks.remittance },
  $transaction: mocks.tx,
} }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: mocks.permission }));
vi.mock("@/lib/retention/hold-evaluator", () => ({ evaluateRetentionHolds: mocks.holds }));
const record = {
  id: "media-id", publicReference: "PMO-test", ownerType: "USER", ownerId: "owner-id", purpose: "OTHER",
  status: "READY", version: 1, storageProvider: "test", storageKey: "private-object",
  detectedMimeType: "image/png", byteSize: 12, retentionUntil: null, deleteRequestedAt: null, createdAt: new Date(0),
};
const actor = { userId: "owner-id", role: "CUSTOMER" as const };
const admin = { userId: "admin-id", role: "SUPER_ADMIN" as const };
function service() { return new PrivateMediaService({ code: "test", delete: mocks.remove } as unknown as PrivateMediaStorageAdapter); }
beforeEach(() => {
  vi.resetAllMocks();
  mocks.find.mockResolvedValue(record); mocks.update.mockResolvedValue({ ...record, status: "DELETED" });
  mocks.claim.mockResolvedValue({ count: 1 }); mocks.user.mockResolvedValue({ avatarMediaReference: null });
  mocks.tx.mockImplementation(async work => work({ $queryRaw: mocks.lock, user: { findUnique: mocks.user }, privateMediaObject: { updateMany: mocks.claim } }));
  mocks.permission.mockResolvedValue(true); mocks.holds.mockResolvedValue({ hasHold: false, holdCount: 0 });
  mocks.cash.mockResolvedValue(null); mocks.remittance.mockResolvedValue(null);
});

describe("private-media deletion service", () => {
  it("will not let a read-only administrator delete another user's object", async () => {
    mocks.permission.mockResolvedValue(false);
    await expect(service().requestDeletion({ actor: { ...admin, role: "ADMIN" }, reference: record.publicReference })).rejects.toHaveProperty("code", "PRIVATE_MEDIA_FORBIDDEN");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it.each(["DRIVER_LICENCE", "STORE_VERIFICATION_DOCUMENT", "POD_EVIDENCE", "CLAIM_EVIDENCE", "INCIDENT_EVIDENCE"])("protects retained evidence %s even for a privileged actor", async purpose => {
    mocks.find.mockResolvedValue({ ...record, ownerType: "DRIVER", purpose });
    await expect(service().requestDeletion({ actor: admin, reference: record.publicReference })).rejects.toHaveProperty("code", "PRIVATE_MEDIA_EVIDENCE_REVIEW_REQUIRED");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("preserves linked remittance batch proof even when no individual deposit references it", async () => {
    mocks.find.mockResolvedValue({ ...record, purpose: "DRIVER_CASH_DEPOSIT_RECEIPT", ownerType: "DRIVER" });
    mocks.remittance.mockResolvedValue({ id: "remittance" });
    await expect(service().requestDeletion({ actor: admin, reference: record.publicReference })).rejects.toHaveProperty("code", "DEPOSIT_PROOF_FINANCIAL_HOLD");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("does not delete when legal holds cannot be checked or the retention date is in the future", async () => {
    mocks.holds.mockResolvedValueOnce({ hasHold: true, activeHoldReason: "RETENTION_HOLD_LOOKUP_UNAVAILABLE", holdCount: 0 });
    await expect(service().requestDeletion({ actor, reference: record.publicReference })).rejects.toHaveProperty("code", "PRIVATE_MEDIA_RETENTION_HOLD");
    mocks.find.mockResolvedValueOnce({ ...record, retentionUntil: new Date(Date.now() + 60000) });
    await expect(service().requestDeletion({ actor, reference: record.publicReference })).rejects.toHaveProperty("code", "PRIVATE_MEDIA_RETENTION_HOLD");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("protects an active avatar and rechecks the object version before external deletion", async () => {
    mocks.user.mockResolvedValueOnce({ avatarMediaReference: record.publicReference });
    await expect(service().requestDeletion({ actor, reference: record.publicReference })).rejects.toHaveProperty("code", "PRIVATE_MEDIA_EVIDENCE_REVIEW_REQUIRED");
    mocks.claim.mockResolvedValueOnce({ count: 0 });
    await expect(service().requestDeletion({ actor, reference: record.publicReference })).rejects.toHaveProperty("code", "PRIVATE_MEDIA_RETENTION_HOLD");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("retires an authorized unassociated object before deleting provider bytes", async () => {
    await expect(service().requestDeletion({ actor, reference: record.publicReference })).resolves.toHaveProperty("status", "DELETED");
    expect(mocks.claim).toHaveBeenCalledWith(expect.objectContaining({ where: { id: record.id, version: record.version, deletedAt: null }, data: expect.objectContaining({ status: "DELETE_REQUESTED" }) }));
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(mocks.remove.mock.invocationCallOrder[0]);
    expect(mocks.remove).toHaveBeenCalledWith(record.storageKey);
  });
});
