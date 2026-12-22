import { beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

const mock = vi.hoisted(() => ({ find: vi.fn(), attached: vi.fn(), permission: vi.fn(), log: vi.fn(), store: vi.fn(), read: vi.fn(), storeAccess: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    privateMediaObject: { findUnique: mock.find },
    privateMediaAccessLog: { create: mock.log },
    store: { findUnique: mock.store },
    managedMarketingRequestCreative: { findFirst: mock.attached },
  },
}));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: mock.permission }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mock.storeAccess }));
vi.mock("@/lib/private-media/cloudinary-private-video-storage", () => ({
  CLOUDINARY_PRIVATE_VIDEO_CODE: "CLOUDINARY_AUTHENTICATED_VIDEO",
  createCloudinaryPrivateVideoStorageAdapter: () => ({ code: "CLOUDINARY_AUTHENTICATED_VIDEO", read: mock.read, write: vi.fn(), delete: vi.fn() }),
}));
import { PrivateMediaService } from "@/lib/private-media/private-media.service";
const record = { id: "media-1", publicReference: "PMO-1", ownerType: "STORE", ownerId: "seller-1", purpose: "OTHER", storageProvider: "CLOUDINARY_AUTHENTICATED_VIDEO", storageKey: "private-media/key", status: "READY", detectedMimeType: "video/mp4", originalFileName: "marketing.mp4" };
const reviewer = { actor: { userId: "reviewer", role: "ADMIN" as const }, reference: record.publicReference };

beforeEach(() => {
  vi.resetAllMocks();
  mock.find.mockResolvedValue(record);
  mock.store.mockResolvedValue({ ownerUserId: "unrelated" });
  mock.storeAccess.mockRejectedValue(new Error("denied"));
  mock.permission.mockImplementation(({ permissionKey }) => permissionKey === PERMISSIONS.MANAGED_MARKETING_REQUESTS_REVIEW);
  mock.attached.mockResolvedValue({ id: "attachment" });
  mock.read.mockResolvedValue(Uint8Array.of(1, 2));
});
describe("reviewer read-only access for submitted marketing creative", () => {
  it("can download only through an exact non-draft store campaign attachment", async () => {
    expect(await new PrivateMediaService().read(reviewer)).toMatchObject({ mimeType: "video/mp4", bytes: Uint8Array.of(1, 2) });
    expect(mock.attached).toHaveBeenCalledWith({ where: { privateMediaObjectId: record.id, request: { storeId: record.ownerId, status: { not: "DRAFT" } } }, select: { id: true } });
    expect(mock.log).toHaveBeenCalledWith({ data: expect.objectContaining({ outcome: "ALLOWED", actorUserId: "reviewer", privateMediaObjectId: record.id }) });
  });
  it("denies unsubmitted/unattached artwork, seller verification files and a reviewer whose permission was revoked", async () => {
    mock.attached.mockResolvedValueOnce(null);
    await expect(new PrivateMediaService().read(reviewer)).rejects.toHaveProperty("code", "PRIVATE_MEDIA_FORBIDDEN");
    mock.find.mockResolvedValueOnce({ ...record, purpose: "STORE_VERIFICATION_DOCUMENT" });
    await expect(new PrivateMediaService().read(reviewer)).rejects.toHaveProperty("code", "PRIVATE_MEDIA_FORBIDDEN");
    mock.permission.mockResolvedValue(false);
    await expect(new PrivateMediaService().read(reviewer)).rejects.toHaveProperty("code", "PRIVATE_MEDIA_FORBIDDEN");
    expect(mock.read).not.toHaveBeenCalled();
  });
});
