import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { PlatformError } from "@/lib/client-platform/contracts";
import { getGlobalCommercePolicyRevision } from "./commerce-readiness-revision";

export type StoreOwnerReviewSnapshot = {
  ownerId: string | null;
  storeRevision: number;
  globalRevision: number;
  status: "PENDING" | "ACTIVE";
  updatedAt?: string;
};

/** Called under the store lock for every write in the combined owner workflow. */
export async function assertStoreOwnerReviewSnapshot(
  tx: Prisma.TransactionClient | typeof prisma,
  storeId: string,
  actorId: string,
  expected: StoreOwnerReviewSnapshot,
  requireReadyOwner = true,
) {
  if (!await isActiveSuperAdmin(tx, actorId)) {
    throw new PlatformError("STORE_OWNER_APPROVAL_DENIED", "An active Super Admin is required.", 403);
  }
  const [store, globalRevision] = await Promise.all([
    tx.store.findUnique({ where: { id: storeId }, select: {
      status: true, ownerUserId: true, updatedAt: true, commerceReadinessRevision: true, isQaAcceptance: true,
      ownerUser: { select: { status: true, emailVerifiedAt: true } },
    } }),
    getGlobalCommercePolicyRevision(tx),
  ]);
  if (!store) throw new PlatformError("STORE_NOT_FOUND", "Store not found.", 404);
  if (store.isQaAcceptance) throw new PlatformError("QA_STORE_PRIVATE", "QA stores cannot use commercial publication.", 422);
  if (store.status !== expected.status || store.ownerUserId !== expected.ownerId || store.commerceReadinessRevision !== expected.storeRevision ||
      globalRevision !== expected.globalRevision ||
      (expected.updatedAt && store.updatedAt.toISOString() !== expected.updatedAt)) {
    throw new PlatformError("STORE_REVIEW_STALE", "Store details or platform policies changed. Refresh and review the latest information.", 409);
  }
  if (requireReadyOwner && (store.ownerUser?.status !== "ACTIVE" || !store.ownerUser.emailVerifiedAt)) {
    throw new PlatformError("STORE_OWNER_NOT_READY", "The vendor account is no longer active and email-verified. Refresh the store and resolve account access before publishing.", 409);
  }
}
