import type { Prisma } from "@prisma/client";
import { recordAdminAlertIntentInTx } from "./admin-alert-dispatch.service";
import { NotificationPolicyError } from "./contracts";

export const storeReadinessNoticeOperationId = (storeId: string, version: number) =>
  `store-readiness-loss:${storeId}:${version}`;

export const initialStoreReadinessNoticeOperationId = (storeId: string, ownerUserId: string) =>
  `store-readiness-incomplete:${storeId}:${ownerUserId}`;

/** Once per approved store/owner, including legacy active but uncertified stores.
 * Ordinary vendor saves cannot produce duplicate email or admin inbox alerts. */
export async function recordStoreInitialReadinessNoticeInTx(tx: Prisma.TransactionClient, input: Readonly<{
  storeId: string; ownerUserId: string; projectionVersion: number; reasons: readonly string[];
}>) {
  const operationId = initialStoreReadinessNoticeOperationId(input.storeId, input.ownerUserId);
  const summary = (input.reasons.join("; ") || "Checkout readiness needs review").slice(0, 160);
  const inserted = await tx.notificationEventIntent.createMany({ skipDuplicates: true, data: [{
    sourceAuthority: "STORE_READINESS", eventType: "STORE_CHECKOUT_READINESS_LOST",
    aggregateReference: input.storeId, operationId,
    safePayload: { ownerUserId: input.ownerUserId, projectionVersion: input.projectionVersion, reason: summary },
  }] });
  if (inserted.count === 0) return;
  await recordAdminAlertIntentInTx(tx, {
    eventType: "STORE_READINESS_BLOCKER",
    aggregateReference: operationId,
    title: "Store setup requires checkout review",
    summary,
    adminPath: `/admin/stores/${encodeURIComponent(input.storeId)}/readiness`,
    metadata: { storeId: input.storeId, projectionVersion: input.projectionVersion },
  });
}

/** Only called on a committed ACTIVE -> INELIGIBLE projection transition,
 * under the same store-row lock. The normal notification worker delivers it. */
export async function recordStoreReadinessLossInTx(tx: Prisma.TransactionClient, input: Readonly<{
  storeId: string; ownerUserId: string | null; projectionVersion: number; reasons: readonly string[];
}>) {
  const summary = (input.reasons.join("; ") || "Checkout readiness needs review").slice(0, 160);
  const operationId = storeReadinessNoticeOperationId(input.storeId, input.projectionVersion);
  await recordAdminAlertIntentInTx(tx, {
    eventType: "STORE_READINESS_BLOCKER",
    aggregateReference: operationId,
    title: "Previously eligible store requires checkout review",
    summary,
    adminPath: `/admin/stores/${encodeURIComponent(input.storeId)}/readiness`,
    metadata: { storeId: input.storeId, projectionVersion: input.projectionVersion },
  });
  if (!input.ownerUserId) return;
  await tx.notificationEventIntent.createMany({ skipDuplicates: true, data: [{
    sourceAuthority: "STORE_READINESS", eventType: "STORE_CHECKOUT_READINESS_LOST",
    aggregateReference: input.storeId, operationId,
    safePayload: { ownerUserId: input.ownerUserId, projectionVersion: input.projectionVersion, reason: summary },
  }] });
}

/** The outbox stores a server-observed transition, never a caller-provided
 * email address. Recheck current ownership at both materialization and send. */
export async function resolveStoreReadinessNoticePayload(db: Prisma.TransactionClient, intent: Readonly<{
  aggregateReference: string; operationId: string; safePayload: unknown;
}>) {
  const invalid = () => new NotificationPolicyError("CLIENT_NOTIFICATION_SOURCE_EVIDENCE_INVALID");
  if (!intent.safePayload || typeof intent.safePayload !== "object" || Array.isArray(intent.safePayload)) throw invalid();
  const { ownerUserId, projectionVersion, reason } = intent.safePayload as Record<string, unknown>;
  if (typeof ownerUserId !== "string" || !ownerUserId.trim() || typeof projectionVersion !== "number" || !Number.isSafeInteger(projectionVersion) || projectionVersion < 1 ||
      typeof reason !== "string" || !reason.trim() || reason.length > 160) throw invalid();
  const initial = intent.operationId === initialStoreReadinessNoticeOperationId(intent.aggregateReference, ownerUserId);
  if (!initial && (projectionVersion < 2 ||
      intent.operationId !== storeReadinessNoticeOperationId(intent.aggregateReference, projectionVersion))) throw invalid();
  const projection = await db.storefrontStoreDocument.findUnique({
    where: { storeId: intent.aggregateReference },
    select: { projectionVersion: true, store: { select: { ownerUserId: true, isQaAcceptance: true, name: true } } },
  });
  if (!projection || projection.projectionVersion < projectionVersion || projection.store.isQaAcceptance || projection.store.ownerUserId !== ownerUserId) throw invalid();
  return { storeOwnerUserId: ownerUserId, storeName: projection.store.name.slice(0, 160), reason };
}
