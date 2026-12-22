import { CLOUDINARY_PRIVATE_IMAGE_CODE, createCloudinaryPrivateImageStorageAdapter } from "./cloudinary-private-image-storage";
import { CLOUDINARY_PRIVATE_VIDEO_CODE, createCloudinaryPrivateVideoStorageAdapter } from "./cloudinary-private-video-storage";
import { hasBoundedMp4Container, MARKETING_VIDEO_MIME, MAX_MARKETING_VIDEO_BYTES } from "./marketing-video-policy";
import { storeAccess } from "@/lib/client-platform/store-access";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { PrivateMediaOwnerType, PrivateMediaPurpose, PrivateMediaStatus, UserRole } from "@/types/db";
import { createPrivateMediaStorageAdapter, type PrivateMediaStorageAdapter, PrivateMediaStorageError } from "./private-media-storage";
import { normalizePrivateRaster, PrivateRasterError } from "./normalize-private-raster";
import { evaluateRetentionHolds } from "@/lib/retention/hold-evaluator";

const MAX_PRIVATE_MEDIA_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);

export class PrivateMediaPolicyError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 503,
    message: string,
  ) {
    super(message);
    this.name = "PrivateMediaPolicyError";
  }
}

export type PrivateMediaActor = Readonly<{ userId: string; role: UserRole }>;
export type PrivateMediaUploadInput = Readonly<{
  actor: PrivateMediaActor;
  ownerType: PrivateMediaOwnerType;
  ownerId: string;
  purpose: PrivateMediaPurpose;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  retentionUntil?: Date | null;
}>;

function detectedMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 5 && Buffer.from(bytes.slice(0, 5)).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && Buffer.from(bytes.slice(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 12 && Buffer.from(bytes.slice(0, 4)).toString("ascii") === "RIFF" && Buffer.from(bytes.slice(8, 12)).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

function assertUpload(input: PrivateMediaUploadInput): string {
  const fileName = input.fileName.trim();
  if (!fileName || fileName.length > 180 || /[\\/\0]/.test(fileName)) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_FILENAME_INVALID", 422, "File name is invalid.");
  if (input.mimeType === MARKETING_VIDEO_MIME) {
    if (input.ownerType !== "STORE" || input.purpose !== "OTHER") throw new PrivateMediaPolicyError("PRIVATE_MEDIA_MIME_NOT_ALLOWED", 422, "Video is allowed only for private store campaign artwork.");
    if (input.bytes.byteLength > MAX_MARKETING_VIDEO_BYTES) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_SIZE_INVALID", 413, "Campaign video exceeds 4 MB.");
    if (!hasBoundedMp4Container(input.bytes)) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_CONTENT_MISMATCH", 422, "Select a valid MP4 campaign video.");
    return fileName;
  }
  if (!ALLOWED_MIME_TYPES.has(input.mimeType)) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_MIME_NOT_ALLOWED", 422, "The file type is not allowed for private evidence.");
  if (input.bytes.byteLength < 1 || input.bytes.byteLength > MAX_PRIVATE_MEDIA_BYTES) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_SIZE_INVALID", 413, "Private evidence must be between 1 byte and 10 MB.");
  const detected = detectedMime(input.bytes);
  if (detected !== input.mimeType) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_CONTENT_MISMATCH", 422, "File content does not match the declared type.");
  return fileName;
}

function assertPurposeOwner(ownerType: PrivateMediaOwnerType, purpose: PrivateMediaPurpose): void {
  const driverPurposes = new Set<PrivateMediaPurpose>(["DRIVER_IDENTITY_DOCUMENT", "DRIVER_LICENCE", "DRIVER_PROFILE_PHOTO", "DRIVER_CASH_DEPOSIT_RECEIPT"]);
  const vehiclePurposes = new Set<PrivateMediaPurpose>(["VEHICLE_REGISTRATION", "VEHICLE_LICENCE_DISC", "VEHICLE_INSURANCE", "VEHICLE_COMPLIANCE_IMAGE"]);
  if (ownerType === "DRIVER" && driverPurposes.has(purpose)) return;
  if (ownerType === "VEHICLE" && vehiclePurposes.has(purpose)) return;
  if (ownerType === "CLAIM" && purpose === "CLAIM_EVIDENCE") return;
  if (ownerType === "PROOF_OF_DELIVERY" && purpose === "POD_EVIDENCE") return;
  if (ownerType === "STORE" && purpose === "STORE_VERIFICATION_DOCUMENT") return;
  if (ownerType === "INCIDENT" && purpose === "INCIDENT_EVIDENCE") return;
  if (purpose === "OTHER") return;
  throw new PrivateMediaPolicyError("PRIVATE_MEDIA_PURPOSE_OWNER_MISMATCH", 422, "This private-media purpose is not allowed for the selected owner.");
}

function storageError(error: unknown): never {
  if (error instanceof PrivateMediaStorageError) {
    if (error.code === "PRIVATE_MEDIA_VIDEO_INVALID") throw new PrivateMediaPolicyError(error.code, 422, error.message);
    throw new PrivateMediaPolicyError(error.code, 503, "Private media storage is unavailable.");
  }
  throw error;
}

export class PrivateMediaService {
  private readonly storage: PrivateMediaStorageAdapter;
  constructor(private readonly storageOverride?: PrivateMediaStorageAdapter) { this.storage = storageOverride ?? createPrivateMediaStorageAdapter(); }

  async upload(input: PrivateMediaUploadInput) {
    const fileName = assertUpload(input);
    assertPurposeOwner(input.ownerType, input.purpose);
    await this.assertCanManageOwner(input.actor, input.ownerType, input.ownerId, input.purpose);
    const raster = input.mimeType.startsWith("image/");
    let bytes = input.bytes;
    if (raster) {
      try { bytes = await normalizePrivateRaster(input.bytes, input.mimeType); }
      catch (error) { if (error instanceof PrivateRasterError) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_IMAGE_CONTENT_INVALID", 422, error.message); throw error; }
      if (bytes.byteLength > MAX_PRIVATE_MEDIA_BYTES) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_SIZE_INVALID", 413, "Normalized private evidence exceeds 10 MB.");
    }
    // Normalize only new raster evidence; existing objects are untouched. PDFs
    // and explicitly injected storage adapters retain their existing routing.
    let storage: PrivateMediaStorageAdapter;
    try {
      storage = input.mimeType === MARKETING_VIDEO_MIME
        ? createCloudinaryPrivateVideoStorageAdapter()
        : !this.storageOverride && input.mimeType.startsWith("image/") ? createCloudinaryPrivateImageStorageAdapter() : this.storage;
    }
    catch (error) { storageError(error); }
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const duplicate = await prisma.privateMediaObject.findFirst({
      where: { ownerType: input.ownerType, ownerId: input.ownerId, purpose: input.purpose, checksum, storageProvider: storage.code, status: PrivateMediaStatus.READY },
      orderBy: { createdAt: "asc" },
    });
    if (duplicate) return this.safeMetadata(duplicate);
    const id = randomUUID();
    const storageKey = `private-media/${id}`;
    const publicReference = `PMO-${id}`;
    const record = await prisma.privateMediaObject.create({
      data: {
        id,
        publicReference,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
        purpose: input.purpose,
        storageProvider: storage.code,
        storageKey,
        originalFileName: fileName,
        declaredMimeType: input.mimeType,
        retentionUntil: input.retentionUntil ?? null,
        createdByUserId: input.actor.userId,
        ...(raster ? { metadata: { rasterNormalization: "PRIVATE_RASTER_V1", sourceChecksum: createHash("sha256").update(input.bytes).digest("hex"), sourceByteSize: input.bytes.byteLength } } : {}),
      },
    });
    try {
      await storage.write({ key: storageKey, bytes, mimeType: input.mimeType });
      const ready = await prisma.privateMediaObject.update({
        where: { id: record.id },
        data: { status: PrivateMediaStatus.READY, detectedMimeType: input.mimeType, byteSize: bytes.byteLength, checksum },
      });
      return this.safeMetadata(ready);
    } catch (error) {
      // The key was generated for this intake alone. Clean up partial provider
      // writes and uploads whose READY database write failed; a failed cleanup
      // leaves a durable quarantined record for provider-aware operator recovery.
      await storage.delete(storageKey).catch(() => undefined);
      await prisma.privateMediaObject.update({ where: { id: record.id }, data: { status: PrivateMediaStatus.QUARANTINED, rejectionReason: error instanceof Error ? error.name : "PRIVATE_MEDIA_STORAGE_FAILURE" } }).catch(() => undefined);
      storageError(error);
    }
  }

  async uploadForDriver(input: Readonly<{ actor: PrivateMediaActor; purpose: PrivateMediaPurpose; vehicleId?: string; fileName: string; mimeType: string; bytes: Uint8Array; retentionUntil?: Date | null }>) {
    const driver = await prisma.driverProfile.findUnique({ where: { userId: input.actor.userId }, select: { id: true } });
    if (!driver) throw new PrivateMediaPolicyError("DRIVER_PROFILE_NOT_FOUND", 404, "Driver profile was not found.");
    if (input.vehicleId) {
      const vehicle = await prisma.vehicle.findFirst({ where: { id: input.vehicleId, driverProfileId: driver.id, archivedAt: null }, select: { id: true } });
      if (!vehicle) throw new PrivateMediaPolicyError("VEHICLE_NOT_FOUND", 404, "Vehicle was not found.");
      return this.upload({ actor: input.actor, ownerType: PrivateMediaOwnerType.VEHICLE, ownerId: vehicle.id, purpose: input.purpose, fileName: input.fileName, mimeType: input.mimeType, bytes: input.bytes, retentionUntil: input.retentionUntil });
    }
    return this.upload({ actor: input.actor, ownerType: PrivateMediaOwnerType.DRIVER, ownerId: driver.id, purpose: input.purpose, fileName: input.fileName, mimeType: input.mimeType, bytes: input.bytes, retentionUntil: input.retentionUntil });
  }

  private storageForProvider(code: string): PrivateMediaStorageAdapter {
    if (code === CLOUDINARY_PRIVATE_IMAGE_CODE) return createCloudinaryPrivateImageStorageAdapter();
    if (code === CLOUDINARY_PRIVATE_VIDEO_CODE) return createCloudinaryPrivateVideoStorageAdapter();
    return this.storage;
  }

  async read(input: Readonly<{ actor: PrivateMediaActor; reference: string; requestReference?: string }>) {
    const record = await prisma.privateMediaObject.findUnique({ where: { publicReference: input.reference } });
    if (!record) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_NOT_FOUND", 404, "Private media was not found.");
    let allowed = await this.canAccess(input.actor, record.ownerType, record.ownerId, record.purpose);
    // A campaign reviewer may inspect the exact submitted creative, not the
    // merchant's wider private-media library or verification documents.
    if (!allowed && record.ownerType === "STORE" && record.purpose === "OTHER" &&
      input.actor.role === UserRole.ADMIN &&
      await hasPermission({ userId: input.actor.userId, role: input.actor.role, permissionKey: PERMISSIONS.MANAGED_MARKETING_REQUESTS_REVIEW })) {
      allowed = Boolean(await prisma.managedMarketingRequestCreative.findFirst({
        where: { privateMediaObjectId: record.id, request: { storeId: record.ownerId, status: { not: "DRAFT" } } },
        select: { id: true },
      }));
    }
    await prisma.privateMediaAccessLog.create({ data: { privateMediaObjectId: record.id, actorUserId: input.actor.userId, action: "READ", outcome: allowed ? "ALLOWED" : "DENIED", requestReference: input.requestReference } });
    if (!allowed) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_FORBIDDEN", 403, "You cannot access this private media.");
    if (record.status !== PrivateMediaStatus.READY && record.status !== PrivateMediaStatus.RETAINED) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_UNAVAILABLE", 409, "Private media is not available.");
    try {
      return { bytes: await this.storageForProvider(record.storageProvider).read(record.storageKey), mimeType: record.detectedMimeType ?? record.declaredMimeType, fileName: record.originalFileName };
    } catch (error) {
      storageError(error);
    }
  }

  async requestDeletion(input: Readonly<{ actor: PrivateMediaActor; reference: string }>) {
    const record = await prisma.privateMediaObject.findUnique({ where: { publicReference: input.reference } });
    if (!record) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_NOT_FOUND", 404, "Private media was not found.");
    const ownsRecord = record.ownerType === PrivateMediaOwnerType.USER && record.ownerId === input.actor.userId;
    const canDelete = ownsRecord || await hasPermission({ userId: input.actor.userId, role: input.actor.role, permissionKey: PERMISSIONS.PRIVATE_MEDIA_DELETE });
    if (!canDelete) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_FORBIDDEN", 403, "You cannot delete this private media.");
    if (record.status === PrivateMediaStatus.DELETED) return this.safeMetadata(record);
    if (record.status === PrivateMediaStatus.PENDING_UPLOAD) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_RETENTION_HOLD", 409, "The upload is still being processed.");
    // The service is also called by background processors, not just the HTTP
    // route. Derive hold and retention authority from the stored object.
    const [objectHold, ownerHold] = await Promise.all([
      evaluateRetentionHolds({ subjectType: "PrivateMediaObject", subjectReference: record.publicReference }),
      evaluateRetentionHolds({ subjectType: record.ownerType, subjectReference: record.ownerId }),
    ]);
    if (objectHold.hasHold || ownerHold.hasHold || (record.retentionUntil && record.retentionUntil > new Date())) {
      throw new PrivateMediaPolicyError("PRIVATE_MEDIA_RETENTION_HOLD", 409, "This document cannot be deleted while its retention or legal hold is active or cannot be verified.");
    }
    if (record.purpose === PrivateMediaPurpose.DRIVER_CASH_DEPOSIT_RECEIPT) {
      const [linked, remittance] = await Promise.all([
        prisma.driverCashDeposit.findFirst({ where: { privateMediaObjectId: record.id }, select: { id: true } }),
        prisma.driverCashRemittanceBatch.findFirst({ where: { privateMediaObjectId: record.id }, select: { id: true } }),
      ]);
      if (linked || remittance) throw new PrivateMediaPolicyError("DEPOSIT_PROOF_FINANCIAL_HOLD", 409, "This document is associated with a cash remittance. Request a governed retention review before deletion.");
    }
    // Generic deletion has no category-specific authority to retire compliance,
    // POD, claim, verification, incident or advertising assets. Some of these
    // are referenced through historical evidence rather than a foreign key.
    if (record.ownerType !== PrivateMediaOwnerType.USER || record.purpose !== PrivateMediaPurpose.OTHER) {
      throw new PrivateMediaPolicyError("PRIVATE_MEDIA_EVIDENCE_REVIEW_REQUIRED", 409, "This document is retained as operational evidence. Request a category-specific retention review.");
    }
    // Serialize with profile attachment/replacement: an uploaded object can
    // be retired only when it is not the current avatar. Recheck its version
    // before revoking availability; an already retired object can be retried.
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${record.ownerId} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: record.ownerId }, select: { avatarMediaReference: true } });
      if (!user || user.avatarMediaReference === record.publicReference) {
        throw new PrivateMediaPolicyError("PRIVATE_MEDIA_EVIDENCE_REVIEW_REQUIRED", 409, "This document is currently associated with an account.");
      }
      const changed = await tx.privateMediaObject.updateMany({
        where: { id: record.id, version: record.version, deletedAt: null },
        data: { status: PrivateMediaStatus.DELETE_REQUESTED, deleteRequestedAt: record.deleteRequestedAt ?? new Date(), version: { increment: 1 } },
      });
      if (changed.count !== 1) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_RETENTION_HOLD", 409, "The document changed. Retry deletion after refreshing.");
    });
    try {
      await this.storageForProvider(record.storageProvider).delete(record.storageKey);
      return this.safeMetadata(await prisma.privateMediaObject.update({ where: { id: record.id }, data: { status: PrivateMediaStatus.DELETED, deletedAt: new Date(), version: { increment: 1 } } }));
    } catch (error) {
      storageError(error);
    }
  }

  async getMetadata(input: Readonly<{ actor: PrivateMediaActor; reference: string }>) {
    const record = await prisma.privateMediaObject.findUnique({ where: { publicReference: input.reference } });
    if (!record) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_NOT_FOUND", 404, "Private media was not found.");
    if (!await this.canAccess(input.actor, record.ownerType, record.ownerId, record.purpose)) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_FORBIDDEN", 403, "You cannot access this private media.");
    return this.safeMetadata(record);
  }

  /** Reusable authorization authority for a controlled reference association.
   * It never returns a storage key or file content. */
  async assertIncidentEvidenceEntitlement(input: Readonly<{ actor: PrivateMediaActor; privateMediaObjectId: string; incidentId: string }>) {
    const record = await prisma.privateMediaObject.findUnique({ where: { id: input.privateMediaObjectId } });
    if (!record) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_NOT_FOUND", 404, "Private media was not found.");
    const allowed = record.ownerType === PrivateMediaOwnerType.INCIDENT
      && record.ownerId === input.incidentId
      && record.purpose === PrivateMediaPurpose.INCIDENT_EVIDENCE
      && await this.canAccess(input.actor, record.ownerType, record.ownerId, record.purpose);
    await prisma.privateMediaAccessLog.create({ data: { privateMediaObjectId: record.id, actorUserId: input.actor.userId, action: "INCIDENT_EVIDENCE_ATTACH", outcome: allowed ? "ALLOWED" : "DENIED" } });
    if (!allowed) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_FORBIDDEN", 403, "Private media is not authorized as incident evidence.");
    if (record.status !== PrivateMediaStatus.READY && record.status !== PrivateMediaStatus.RETAINED) throw new PrivateMediaPolicyError("PRIVATE_MEDIA_UNAVAILABLE", 409, "Private media is not available.");
    return { id: record.id };
  }

  private safeMetadata(record: { publicReference: string; ownerType: PrivateMediaOwnerType; purpose: PrivateMediaPurpose; status: PrivateMediaStatus; detectedMimeType: string | null; byteSize: number | null; retentionUntil: Date | null; createdAt: Date }) {
    return { publicReference: record.publicReference, ownerType: record.ownerType, purpose: record.purpose, status: record.status, mimeType: record.detectedMimeType, byteSize: record.byteSize, retentionUntil: record.retentionUntil?.toISOString() ?? null, createdAt: record.createdAt.toISOString() };
  }

  private async assertCanManageOwner(actor: PrivateMediaActor, ownerType: PrivateMediaOwnerType, ownerId: string, purpose?: PrivateMediaPurpose): Promise<void> {
    if (await this.canAccess(actor, ownerType, ownerId, purpose)) return;
    throw new PrivateMediaPolicyError("PRIVATE_MEDIA_OWNER_FORBIDDEN", 403, "You cannot upload private media for this owner.");
  }

  private async canAccess(actor: PrivateMediaActor, ownerType: PrivateMediaOwnerType, ownerId: string, purpose?: PrivateMediaPurpose): Promise<boolean> {
    // Claim assets are case-scoped. A broad media permission never bypasses
    // ownership or the separate claims investigation/decision authority.
    if (ownerType === PrivateMediaOwnerType.CLAIM) {
      const claim = await prisma.claim.findUnique({ where: { id: ownerId }, select: { claimantUserId: true, marketplaceOrderId: true, order: { select: { store: { select: { ownerUserId: true } }, currentDriverProfile: { select: { userId: true } } } } } });
      if (claim?.claimantUserId === actor.userId || claim?.order?.store?.ownerUserId === actor.userId || claim?.order?.currentDriverProfile?.userId === actor.userId) return true;
      if (claim?.marketplaceOrderId) {
        const storeParticipant = await prisma.marketplaceStoreOrder.findFirst({ where: { marketplaceOrderId: claim.marketplaceOrderId, store: { ownerUserId: actor.userId } }, select: { id: true } });
        if (storeParticipant) return true;
        if (actor.role === UserRole.DRIVER) {
          const driverParticipant = await prisma.marketplaceStoreOrder.findFirst({ where: { marketplaceOrderId: claim.marketplaceOrderId, deliveryBridge: { courierOrder: { currentDriverProfile: { userId: actor.userId } } } }, select: { id: true } });
          if (driverParticipant) return true;
        }
      }
      return await hasPermission({ userId: actor.userId, role: actor.role, permissionKey: PERMISSIONS.CLAIMS_INVESTIGATE })
        || await hasPermission({ userId: actor.userId, role: actor.role, permissionKey: PERMISSIONS.CLAIMS_DECIDE });
    }
    if (ownerType === PrivateMediaOwnerType.USER) return ownerId === actor.userId;
    // POD intake is owned by its canonical courier order before final delivery
    // proof exists. Only an assigned active driver can upload through the
    // separate delivery-proof route; completed assignments retain read access.
    if (ownerType === PrivateMediaOwnerType.PROOF_OF_DELIVERY && actor.role === UserRole.DRIVER) {
      const assignment = await prisma.orderAssignment.findFirst({
        where: { orderId: ownerId, status: { in: ["ACCEPTED", "COMPLETED"] }, driverProfile: { userId: actor.userId, status: "ACTIVE", user: { status: "ACTIVE", role: "DRIVER" } } },
        select: { id: true },
      });
      return Boolean(assignment);
    }
    // Operations staff who can read courier orders may inspect custody
    // evidence for those orders, but not identities, licences, claims, or
    // unrelated private media. The reader audits each accessed object.
    if (ownerType === PrivateMediaOwnerType.PROOF_OF_DELIVERY &&
        (actor.role === UserRole.ADMIN || actor.role === UserRole.SUPER_ADMIN) &&
        await hasPermission({ userId: actor.userId, role: actor.role, permissionKey: PERMISSIONS.ORDERS_READ })) return true;
    // Cash receipts are private finance evidence: only the owning driver and
    // independently authorized COD finance reviewers may read them.
    if (ownerType === PrivateMediaOwnerType.DRIVER && purpose === PrivateMediaPurpose.DRIVER_CASH_DEPOSIT_RECEIPT) {
      const owner = await prisma.driverProfile.findUnique({ where: { id: ownerId }, select: { userId: true } });
      if (owner?.userId === actor.userId) return true;
      return (actor.role === UserRole.ADMIN || actor.role === UserRole.SUPER_ADMIN)
        && await hasPermission({ userId: actor.userId, role: actor.role, permissionKey: "cod_operations.manage" });
    }
    if (actor.role === UserRole.SUPER_ADMIN || await hasPermission({ userId: actor.userId, role: actor.role, permissionKey: PERMISSIONS.PRIVATE_MEDIA_READ })) return true;
    if (ownerType === PrivateMediaOwnerType.DRIVER) {
      const owner = await prisma.driverProfile.findUnique({ where: { id: ownerId }, select: { userId: true } });
      return owner?.userId === actor.userId;
    }
    if (ownerType === PrivateMediaOwnerType.VEHICLE) {
      const owner = await prisma.vehicle.findUnique({ where: { id: ownerId }, select: { driverProfile: { select: { userId: true } } } });
      return owner?.driverProfile.userId === actor.userId;
    }
    if (ownerType === PrivateMediaOwnerType.STORE) {
      const owner = await prisma.store.findUnique({ where: { id: ownerId }, select: { ownerUserId: true } });
      if(owner?.ownerUserId === actor.userId)return true;
      if(purpose!==PrivateMediaPurpose.OTHER)return false;
      try{return (await storeAccess(actor.userId,"marketing.artwork")).store.id===ownerId;}catch{return false;}
    }
    if (ownerType === PrivateMediaOwnerType.INCIDENT) {
      // Incident evidence is restricted to the established private-media read
      // authority; no incident-local bypass is introduced.
      return await hasPermission({ userId: actor.userId, role: actor.role, permissionKey: PERMISSIONS.PRIVATE_MEDIA_READ });
    }
    return false;
  }
}
