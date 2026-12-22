import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { runSerializableTransaction } from "@/lib/db";
import { prisma } from "@/lib/db/prisma";
import { phase5Reference, phase5Repository, safeOperationalText } from "@/lib/operations/phase5-repository";
import { PrivateMediaPolicyError, PrivateMediaService } from "@/lib/private-media/private-media.service";
import { PrivateMediaStorageError } from "@/lib/private-media/private-media-storage";
import { evaluateRetentionHolds } from "./hold-evaluator";
import { isGeneralPrivacyDeletionScope } from "@/lib/privacy/request-workflow";

export const RETENTION_DATA_CLASSES = ["ACCOUNT_PROFILE", "CUSTOMER_ADDRESS", "MARKETING_PREFERENCE_HISTORY", "COOKIE_PREFERENCE_HISTORY", "LEGAL_ACCEPTANCE_EVIDENCE", "LOCATION_DATA", "PRIVATE_MEDIA", "CLAIM_EVIDENCE", "POD_EVIDENCE", "PAYMENT_METADATA", "FINANCIAL_LEDGER", "SECURITY_AUDIT", "DSAR_EXPORT"] as const;
export type RetentionAction = "DELETE" | "ANONYMIZE" | "PSEUDONYMIZE" | "RETAIN" | "ARCHIVE";
export class RetentionError extends Error { constructor(readonly code: string, message = code) { super(message); this.name = "RetentionError"; } }

const SUPPORTED_POLICY_ACTIONS: Readonly<Record<string, readonly RetentionAction[]>> = {
  ACCOUNT_PROFILE: ["ANONYMIZE"],
  PRIVATE_MEDIA: ["DELETE"],
  LOCATION_DATA: ["DELETE"],
};

function isValidRetentionDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 36500;
}

function assertSupportedRetentionPolicy(dataClass: string, action: RetentionAction): void {
  if (!Object.values(RETENTION_DATA_CLASSES).includes(dataClass as (typeof RETENTION_DATA_CLASSES)[number])) {
    throw new RetentionError("RETENTION_POLICY_DATA_CLASS_INVALID");
  }
  if (!SUPPORTED_POLICY_ACTIONS[dataClass]?.includes(action)) {
    throw new RetentionError("RETENTION_POLICY_EXECUTOR_UNAVAILABLE", "This data class and action do not have a production retention executor.");
  }
}

async function lockRetentionDataClass(tx: Prisma.TransactionClient, dataClass: string): Promise<void> {
  // Serialize version allocation and activate/retire transitions per data class,
  // including the first policy when there is no existing row to lock.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`retention-policy:${dataClass}`}))`;
}

export async function listRetentionPolicyVersions() {
  return prisma.retentionPolicyVersion.findMany({
    orderBy: [{ dataClass: "asc" }, { version: "desc" }],
    take: 200,
    select: {
      id: true,
      publicReference: true,
      dataClass: true,
      version: true,
      action: true,
      retentionDays: true,
      effectiveAt: true,
      status: true,
      draftRationale: true,
      legalReviewStatus: true,
      legalReviewReference: true,
      legalReviewReason: true,
      legalReviewedByUserId: true,
      legalReviewedAt: true,
      createdByUserId: true,
      activatedByUserId: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export async function createRetentionPolicyVersion(input: { dataClass: string; action: RetentionAction; retentionDays?: number; effectiveAt?: Date; actorUserId: string; draftRationale: string }) {
  const draftRationale = safeOperationalText(input.draftRationale, 512);
  if (draftRationale.length < 20) throw new RetentionError("RETENTION_POLICY_DRAFT_RATIONALE_REQUIRED");
  if (/(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:\+?\d[\d ()-]{7,}\d))/i.test(draftRationale)) throw new RetentionError("RETENTION_POLICY_DRAFT_PERSONAL_DATA_FORBIDDEN");
  assertSupportedRetentionPolicy(input.dataClass, input.action);
  if (input.retentionDays !== undefined && (!Number.isInteger(input.retentionDays) || input.retentionDays < 0 || input.retentionDays > 36500)) {
    throw new RetentionError("RETENTION_POLICY_DURATION_INVALID");
  }
  if (input.retentionDays === undefined) throw new RetentionError("RETENTION_POLICY_DURATION_REQUIRED");
  const now = new Date();
  if (input.effectiveAt && (!Number.isFinite(input.effectiveAt.valueOf()) || input.effectiveAt <= now)) {
    throw new RetentionError("RETENTION_POLICY_EFFECTIVE_DATE_INVALID", "Use an empty effective date to apply the policy when it is activated, or choose a future date.");
  }

  return prisma.$transaction(async (tx) => {
    await lockRetentionDataClass(tx, input.dataClass);
    const current = await tx.retentionPolicyVersion.aggregate({ where: { dataClass: input.dataClass }, _max: { version: true } });
    const policy = await tx.retentionPolicyVersion.create({
      data: {
        publicReference: phase5Reference("RTP"),
        dataClass: input.dataClass,
        version: (current._max.version ?? 0) + 1,
        action: input.action,
        retentionDays: input.retentionDays,
        draftRationale,
        effectiveAt: input.effectiveAt ?? null,
        createdByUserId: input.actorUserId,
      },
    });
    await tx.adminActivityLog.create({
      data: {
        actorUserId: input.actorUserId,
        action: "CREATE",
        entityType: "RetentionPolicyVersion",
        entityId: policy.id,
        message: "Created a versioned retention-policy draft.",
        metadata: { publicReference: policy.publicReference, dataClass: policy.dataClass, version: policy.version, action: policy.action, retentionDays: policy.retentionDays, draftRationale, effectiveAt: policy.effectiveAt?.toISOString() ?? null },
      },
    });
    return policy;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function reviewRetentionPolicyVersion(input: { publicReference: string; actorUserId: string; decision: "APPROVE" | "REJECT"; reason: string; sourceReference?: string; attested: boolean }) {
  const reason = safeOperationalText(input.reason, 512);
  const sourceReference = input.sourceReference ? safeOperationalText(input.sourceReference, 160) : null;
  if (reason.length < 20) throw new RetentionError("RETENTION_POLICY_REVIEW_REASON_REQUIRED");
  if (/(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:\+?\d[\d ()-]{7,}\d))/i.test(reason)) throw new RetentionError("RETENTION_POLICY_REVIEW_PERSONAL_DATA_FORBIDDEN");
  if (input.attested !== true) throw new RetentionError("RETENTION_POLICY_REVIEW_ATTESTATION_REQUIRED");
  if (input.decision === "APPROVE" && (!sourceReference || sourceReference.length < 3)) {
    throw new RetentionError("RETENTION_POLICY_LEGAL_SOURCE_REQUIRED");
  }
  if (sourceReference && !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/.test(sourceReference)) throw new RetentionError("RETENTION_POLICY_LEGAL_SOURCE_INVALID");

  return prisma.$transaction(async (tx) => {
    const initial = await tx.retentionPolicyVersion.findUnique({ where: { publicReference: input.publicReference } });
    if (!initial) throw new RetentionError("RETENTION_POLICY_NOT_FOUND");
    await lockRetentionDataClass(tx, initial.dataClass);
    const policy = await tx.retentionPolicyVersion.findUnique({ where: { id: initial.id } });
    if (!policy) throw new RetentionError("RETENTION_POLICY_NOT_FOUND");
    if (!policy.createdByUserId || policy.createdByUserId === input.actorUserId) throw new RetentionError("RETENTION_POLICY_REVIEWER_MUST_BE_INDEPENDENT");
    if (policy.status !== "DRAFT" || policy.legalReviewStatus !== "LEGAL_REVIEW_REQUIRED") {
      throw new RetentionError("RETENTION_POLICY_REVIEW_ALREADY_RECORDED");
    }
    const nextLegalReviewStatus = input.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    const reviewedAt = new Date();
    const updated = await tx.retentionPolicyVersion.update({
      where: { id: policy.id },
      data: {
        legalReviewStatus: nextLegalReviewStatus,
        legalReviewReference: sourceReference,
        legalReviewReason: reason,
        legalReviewedByUserId: input.actorUserId,
        legalReviewedAt: reviewedAt,
      },
    });
    await tx.adminActivityLog.create({
      data: {
        actorUserId: input.actorUserId,
        action: "STATUS_CHANGE",
        entityType: "RetentionPolicyVersion",
        entityId: policy.id,
        message: `Independently recorded a retention-policy legal review: ${nextLegalReviewStatus}.`,
        metadata: { publicReference: policy.publicReference, dataClass: policy.dataClass, version: policy.version, decision: input.decision, sourceReference, reason },
      },
    });
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function activateRetentionPolicy(input: { publicReference: string; actorUserId: string }) {
  return prisma.$transaction(async (tx) => {
    const initial = await tx.retentionPolicyVersion.findUnique({ where: { publicReference: input.publicReference } });
    if (!initial) throw new RetentionError("RETENTION_POLICY_NOT_FOUND");
    await lockRetentionDataClass(tx, initial.dataClass);
    const policy = await tx.retentionPolicyVersion.findUnique({ where: { id: initial.id } });
    if (!policy) throw new RetentionError("RETENTION_POLICY_NOT_FOUND");
    assertSupportedRetentionPolicy(policy.dataClass, policy.action as RetentionAction);
    if (!isValidRetentionDays(policy.retentionDays)) throw new RetentionError("RETENTION_POLICY_DURATION_REQUIRED");
    if (policy.legalReviewStatus !== "APPROVED" || !policy.createdByUserId || !policy.legalReviewedByUserId || policy.legalReviewedByUserId === policy.createdByUserId || !policy.legalReviewReference || !policy.legalReviewReason || !policy.legalReviewedAt) {
      throw new RetentionError("RETENTION_POLICY_INDEPENDENT_LEGAL_REVIEW_REQUIRED");
    }
    if (input.actorUserId === policy.legalReviewedByUserId) throw new RetentionError("RETENTION_POLICY_ACTIVATOR_MUST_BE_INDEPENDENT");
    if (policy.status === "ACTIVE") return policy;
    if (policy.status !== "DRAFT") throw new RetentionError("RETENTION_POLICY_INVALID_STATE");

    const now = new Date();
    if (policy.effectiveAt && policy.effectiveAt <= now) throw new RetentionError("RETENTION_POLICY_EFFECTIVE_DATE_PASSED", "Create a new policy version with a current or future effective date; reviewed versions are immutable.");
    const effectiveAt = policy.effectiveAt ?? now;
    let policyReplacedReferences: string[] = [];
    if (effectiveAt > now) {
      const scheduled = await tx.retentionPolicyVersion.findFirst({ where: { dataClass: policy.dataClass, status: "ACTIVE", effectiveAt: { gt: now } }, select: { id: true, publicReference: true } });
      if (scheduled) throw new RetentionError("RETENTION_POLICY_SCHEDULE_CONFLICT");
    } else {
      const replaced = await tx.retentionPolicyVersion.findMany({ where: { dataClass: policy.dataClass, status: "ACTIVE" }, select: { publicReference: true } });
      await tx.retentionPolicyVersion.updateMany({ where: { dataClass: policy.dataClass, status: "ACTIVE" }, data: { status: "RETIRED" } });
      policyReplacedReferences = replaced.map((row) => row.publicReference);
    }

    const activated = await tx.retentionPolicyVersion.update({
      where: { id: policy.id },
      data: { status: "ACTIVE", effectiveAt, activatedByUserId: input.actorUserId },
    });
    await tx.adminActivityLog.create({
      data: {
        actorUserId: input.actorUserId,
        action: "STATUS_CHANGE",
        entityType: "RetentionPolicyVersion",
        entityId: policy.id,
        message: "Activated an independently reviewed retention-policy version.",
        metadata: { publicReference: policy.publicReference, dataClass: policy.dataClass, version: policy.version, effectiveAt: effectiveAt.toISOString(), legalReviewReference: policy.legalReviewReference, legalReviewedByUserId: policy.legalReviewedByUserId, replacedPolicyReferences: policyReplacedReferences },
      },
    });
    return activated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function resolveRetentionPolicy(dataClass: string, at = new Date()) {
  if (!SUPPORTED_POLICY_ACTIONS[dataClass]) throw new RetentionError("RETENTION_POLICY_EXECUTOR_UNAVAILABLE");
  const policies = await phase5Repository.retentionPolicyVersion.findMany({
    where: { dataClass, action: SUPPORTED_POLICY_ACTIONS[dataClass][0], status: "ACTIVE", legalReviewStatus: "APPROVED", retentionDays: { not: null }, effectiveAt: { lte: at }, legalReviewReference: { not: null }, legalReviewReason: { not: null }, legalReviewedByUserId: { not: null }, legalReviewedAt: { not: null }, activatedByUserId: { not: null } },
    orderBy: [{ effectiveAt: "desc" }, { version: "desc" }],
    take: 200,
  });
  const policy = policies.find((candidate) =>
    isValidRetentionDays(candidate.retentionDays)
    &&
    typeof candidate.createdByUserId === "string"
    && typeof candidate.legalReviewedByUserId === "string"
    && typeof candidate.activatedByUserId === "string"
    && candidate.createdByUserId !== candidate.legalReviewedByUserId
    && candidate.activatedByUserId !== candidate.legalReviewedByUserId
  );
  if (!policy) throw new RetentionError("RETENTION_POLICY_NOT_FOUND");
  assertSupportedRetentionPolicy(dataClass, String(policy.action) as RetentionAction);
  return policy;
}
export function eligibleAt(policy: Record<string, unknown>, resourceCreatedAt: Date) { const days = policy.retentionDays; return isValidRetentionDays(days) ? new Date(resourceCreatedAt.getTime() + days * 86400000) : null; }

/**
 * Account-profile anonymisation is an explicit, narrow operation. It must
 * never rewrite financial records or historical shipment addresses. A
 * customer with commercial history or another operating role requires
 * individual evidence review, not automatic account closure.
 */
export async function executeAccountAnonymisation(input: { userId: string; policyVersionId?: string; operationId: string; actorReference: string; privacyRequestReference?: string }) {
  if (!input.policyVersionId) throw new RetentionError("RETENTION_POLICY_REQUIRED");
  const policy = await resolveRetentionPolicy("ACCOUNT_PROFILE");
  if (String(policy.id) !== input.policyVersionId || policy.action !== "ANONYMIZE") throw new RetentionError("RETENTION_POLICY_NOT_CURRENT");
  const retentionResource = await prisma.user.findUnique({ where: { id: input.userId }, select: { createdAt: true } });
  if (!retentionResource) throw new RetentionError("RETENTION_RESOURCE_NOT_FOUND");
  const eligible = eligibleAt(policy, retentionResource.createdAt);
  if (!eligible || eligible > new Date()) throw new RetentionError("RETENTION_NOT_ELIGIBLE");
  const executionKey = `ACCOUNT:${input.userId}:${input.privacyRequestReference ?? "INTERNAL"}:${input.operationId}`;
  return runSerializableTransaction(async tx => {
    await lockRetentionDataClass(tx, "ACCOUNT_PROFILE");
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${input.userId} FOR UPDATE`;
    const replay = await tx.retentionExecution.findUnique({ where: { executionKey } });
    if (replay) {
      if (replay.actorReference !== input.actorReference || replay.policyVersionId !== input.policyVersionId) throw new RetentionError("RETENTION_EXECUTION_CONFLICT");
      return replay;
    }

    const now = new Date();
    const effective = (await tx.retentionPolicyVersion.findMany({
      where: { dataClass: "ACCOUNT_PROFILE", action: "ANONYMIZE", status: "ACTIVE", legalReviewStatus: "APPROVED", effectiveAt: { lte: now }, retentionDays: { not: null }, legalReviewReference: { not: null }, legalReviewReason: { not: null }, legalReviewedByUserId: { not: null }, legalReviewedAt: { not: null }, activatedByUserId: { not: null } },
      orderBy: [{ effectiveAt: "desc" }, { version: "desc" }],
    })).find(candidate => isValidRetentionDays(candidate.retentionDays) && candidate.createdByUserId && candidate.legalReviewedByUserId && candidate.activatedByUserId && candidate.createdByUserId !== candidate.legalReviewedByUserId && candidate.activatedByUserId !== candidate.legalReviewedByUserId);
    if (!effective || effective.id !== input.policyVersionId) throw new RetentionError("RETENTION_POLICY_NOT_CURRENT");
    const user = await tx.user.findUnique({ where: { id: input.userId }, select: { email: true, role: true, createdAt: true } });
    if (!user) throw new RetentionError("RETENTION_RESOURCE_NOT_FOUND");
    const currentEligible = eligibleAt(effective, user.createdAt);
    if (!currentEligible || currentEligible > now) throw new RetentionError("RETENTION_NOT_ELIGIBLE");

    const request = input.privacyRequestReference ? await tx.privacyRequest.findUnique({ where: { publicReference: input.privacyRequestReference } }) : null;
    if (input.privacyRequestReference) {
      if (!request || request.requesterUserId !== input.userId ||
          !["DELETION", "DELETION_OR_ANONYMISATION"].includes(request.requestType) || request.status !== "PROCESSING" ||
          request.identityVerificationStatus !== "VERIFIED" || request.decision !== "APPROVED") {
        throw new RetentionError("RETENTION_VERIFIED_PRIVACY_CASE_REQUIRED");
      }
      if (!isGeneralPrivacyDeletionScope(request.scope)) throw new RetentionError("RETENTION_ACCOUNT_SCOPE_MANUAL_REVIEW_REQUIRED");
      const approval = await tx.privacyRequestEvent.findFirst({
        where: { privacyRequestId: request.id, eventType: request.decision! }, orderBy: { createdAt: "desc" },
        select: { actorUserId: true },
      });
      if (!approval?.actorUserId || (approval.actorUserId === input.actorReference || approval.actorUserId === input.userId)) throw new RetentionError("RETENTION_INDEPENDENT_CASE_APPROVAL_REQUIRED");
      const plan = await tx.privacyRequestExecutionPlan.findUnique({ where: { privacyRequestId: request.id } });
      if (!plan || plan.executionState !== "PLANNED") throw new RetentionError("RETENTION_CASE_EXECUTION_NOT_AVAILABLE");
    }

    const receipt = { executionKey, policyVersionId: effective.id, dataClass: "ACCOUNT_PROFILE", resourceType: "User", resourceReference: input.userId, action: "ANONYMIZE", actorReference: input.actorReference };
    const hold = await tx.retentionHold.findFirst({
      where: { subjectType: { in: ["User", "USER"] }, subjectReference: input.userId, releasedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { reasonCode: true },
    });
    if (hold) return tx.retentionExecution.create({ data: { ...receipt, status: "HELD", safeReasonCode: hold.reasonCode } });

    // Only an account without outstanding or historical commercial duties
    // is eligible for this automated identity-only action.
    const commercialRecords = await Promise.all([
      tx.order.count({ where: { customerId: input.userId } }),
      tx.payment.count({ where: { userId: input.userId } }),
      tx.marketplaceOrder.count({ where: { customerUserId: input.userId } }),
      tx.marketplaceCheckout.count({ where: { customerUserId: input.userId } }),
      tx.subscriptionContract.count({ where: { OR: [{ customerUserId: input.userId }, { payerUserId: input.userId }] } }),
      tx.claim.count({ where: { claimantUserId: input.userId } }),
      tx.wallet.count({ where: { ownerType: "CUSTOMER", ownerId: input.userId, OR: [{ availableBalance: { not: 0 } }, { pendingBalance: { not: 0 } }, { lockedBalance: { not: 0 } }, { transactions: { some: {} } }] } }),
      tx.store.count({ where: { ownerUserId: input.userId } }),
      tx.storeEmployeeMembership.count({ where: { OR: [{ userId: input.userId }, { email: user.email }] } }),
      tx.driverProfile.count({ where: { userId: input.userId } }),
      tx.promoterAccount.count({ where: { userId: input.userId } }),
      tx.promoterProfile.count({ where: { userId: input.userId } }),
      tx.referralEvent.count({ where: { OR: [{ targetUserId: input.userId }, { referralCode: { ownerType: "CUSTOMER", ownerId: input.userId } }] } }),
      tx.customerLoyaltyAccount.count({ where: { userId: input.userId, OR: [{ availablePoints: { not: 0 } }, { debtPoints: { not: 0 } }, { lifetimeEarnedPoints: { not: 0 } }] } }),
    ]);
    if (user.role !== "CUSTOMER" || commercialRecords.some(count => count > 0)) {
      return tx.retentionExecution.create({ data: { ...receipt, status: "HELD", safeReasonCode: "ACCOUNT_COMMERCIAL_OR_OPERATING_RELATIONSHIP_REVIEW_REQUIRED" } });
    }

    if (user.email.endsWith("@anonymized.invalid")) throw new RetentionError("RETENTION_ACCOUNT_PROFILE_ALREADY_ANONYMIZED");
    const token = createHash("sha256").update(input.userId).digest("hex").slice(0, 28);
    await tx.user.update({ where: { id: input.userId }, data: { email: `deleted-${token}@anonymized.invalid`, name: "Deleted account", phone: null, passwordHash: null, avatarMediaReference: null, emailVerifiedAt: null, lastLoginAt: null, status: "DISABLED" } });
    await tx.customerProfile.updateMany({ where: { userId: input.userId }, data: { displayName: null, defaultPhone: null, businessName: null } });
    await tx.session.deleteMany({ where: { userId: input.userId } });
    await tx.passwordResetToken.updateMany({ where: { userId: input.userId, usedAt: null }, data: { usedAt: now } });
    await tx.otpCode.updateMany({ where: { userId: input.userId, consumedAt: null }, data: { consumedAt: now } });
    await tx.referralCode.updateMany({ where: { ownerType: "CUSTOMER", ownerId: input.userId }, data: { isActive: false } });
    await tx.address.updateMany({
      where: { userId: input.userId, pickupOrders: { none: {} }, dropoffOrders: { none: {} }, defaultForStores: { none: {} } },
      data: { label: null, line1: "Anonymized", line2: null, suburb: null, contactName: null, contactPhone: null, city: "Anonymized", province: null, postalCode: null, formattedAddress: null, latitude: null, longitude: null, placeId: null, accessNotes: null, isDefault: false },
    });
    if (request) {
      await tx.privacyRequestExecutionPlan.update({ where: { privacyRequestId: request.id }, data: { executionState: "ACCOUNT_PROFILE_COMPLETED" } });
      await tx.privacyRequestEvent.create({ data: { privacyRequestId: request.id, operationId: `${input.operationId}:ACCOUNT_PROFILE`, eventType: "ACCOUNT_PROFILE_ANONYMIZED", safeReasonCode: "CURRENT_PROFILE_AND_UNLINKED_ADDRESSES_REMOVED", actorUserId: input.actorReference } });
      await tx.adminActivityLog.create({ data: { actorUserId: input.actorReference, action: "STATUS_CHANGE", entityType: "PrivacyRequest", entityId: request.id, message: "Anonymized the approved current customer account profile. Other data domains require separate review.", metadata: { publicReference: request.publicReference, policyReference: effective.publicReference } } });
    }
    return tx.retentionExecution.create({ data: { ...receipt, status: "COMPLETED", safeReasonCode: "CURRENT_PROFILE_ANONYMIZED_OTHER_EVIDENCE_RETAINED" } });
  }, { operationName: "account_profile_anonymisation" });
}

export async function anonymiseVerifiedPrivacyAccount(input: { requestReference: string; policyReference: string; actorUserId: string; operationId: string }) {
  const request = await prisma.privacyRequest.findUnique({ where: { publicReference: input.requestReference }, select: { requesterUserId: true } });
  if (!request?.requesterUserId) throw new RetentionError("RETENTION_VERIFIED_PRIVACY_CASE_REQUIRED");
  const policy = await resolveRetentionPolicy("ACCOUNT_PROFILE");
  if (policy.publicReference !== input.policyReference) throw new RetentionError("RETENTION_POLICY_NOT_CURRENT");
  return executeAccountAnonymisation({ userId: request.requesterUserId, policyVersionId: String(policy.id), operationId: input.operationId, actorReference: input.actorUserId, privacyRequestReference: input.requestReference });
}
export async function executeRetentionTarget(input: { dataClass: string; resourceType: string; resourceReference: string; resourceCreatedAt: Date; subjectType: string; subjectReference: string; operationId: string; actorReference: string }) {
  const policy = await resolveRetentionPolicy(input.dataClass);
  const object = input.dataClass === "PRIVATE_MEDIA" && input.resourceType === "PrivateMediaObject"
    ? await prisma.privateMediaObject.findUnique({ where: { publicReference: input.resourceReference }, select: { createdAt: true, ownerType: true, ownerId: true } })
    : null;
  if (input.dataClass === "PRIVATE_MEDIA" && input.resourceType === "PrivateMediaObject" && !object) throw new RetentionError("RETENTION_RESOURCE_NOT_FOUND");
  const eligible = eligibleAt(policy, object?.createdAt ?? input.resourceCreatedAt);
  if (!eligible || eligible > new Date()) throw new RetentionError("RETENTION_NOT_ELIGIBLE");
  const key = `${policy.id}:${input.resourceType}:${input.resourceReference}:${input.operationId}`; const replay = await phase5Repository.retentionExecution.findUnique({ where: { executionKey: key } }); if (replay) return replay;
  const subjectHold = await evaluateRetentionHolds({ subjectType: object?.ownerType ?? input.subjectType, subjectReference: object?.ownerId ?? input.subjectReference });
  const hold = subjectHold.hasHold || input.resourceType !== "PrivateMediaObject"
    ? subjectHold
    : await evaluateRetentionHolds({ subjectType: "PrivateMediaObject", subjectReference: input.resourceReference });
  if (hold.hasHold) { try { return await phase5Repository.retentionExecution.create({ data: { executionKey: key, policyVersionId: String(policy.id), dataClass: input.dataClass, resourceType: input.resourceType, resourceReference: input.resourceReference, action: String(policy.action), status: "HELD", safeReasonCode: hold.activeHoldReason, actorReference: input.actorReference } }); } catch { const existing = await phase5Repository.retentionExecution.findUnique({ where: { executionKey: key } }); if (existing) return existing; throw new RetentionError("RETENTION_EXECUTION_CONFLICT"); } }
  if (String(policy.action) === "ANONYMIZE" && input.resourceType === "User") return executeAccountAnonymisation({ userId: input.resourceReference, policyVersionId: String(policy.id), operationId: input.operationId, actorReference: input.actorReference });
  if (input.dataClass === "PRIVATE_MEDIA" && input.resourceType === "PrivateMediaObject" && String(policy.action) === "DELETE") {
    let status: "COMPLETED" | "HELD" | "DEFERRED" = "COMPLETED";
    let safeReasonCode = "PRIVATE_MEDIA_DELETED";
    try {
      await new PrivateMediaService().requestDeletion({
        actor: { userId: input.actorReference, role: "SUPER_ADMIN" },
        reference: input.resourceReference,
      });
    } catch (error) {
      if (error instanceof PrivateMediaPolicyError) {
        if (["DEPOSIT_PROOF_FINANCIAL_HOLD", "PRIVATE_MEDIA_RETENTION_HOLD", "PRIVATE_MEDIA_EVIDENCE_REVIEW_REQUIRED"].includes(error.code)) {
          status = "HELD";
          safeReasonCode = error.code;
        } else if (error.code === "PRIVATE_MEDIA_NOT_FOUND") {
          throw new RetentionError("RETENTION_RESOURCE_NOT_FOUND");
        } else if (error.code === "PRIVATE_MEDIA_STORAGE_NOT_CONFIGURED" || error.code === "PRIVATE_MEDIA_STORAGE_FAILURE") {
          status = "DEFERRED";
          safeReasonCode = "PRIVATE_MEDIA_STORAGE_RETRY_REQUIRED";
        } else {
          throw error;
        }
      } else if (error instanceof PrivateMediaStorageError) {
        status = "DEFERRED";
        safeReasonCode = "PRIVATE_MEDIA_STORAGE_RETRY_REQUIRED";
      } else {
        throw error;
      }
    }
    try {
      return await phase5Repository.retentionExecution.create({
        data: {
          executionKey: key,
          policyVersionId: String(policy.id),
          dataClass: input.dataClass,
          resourceType: input.resourceType,
          resourceReference: input.resourceReference,
          action: String(policy.action),
          status,
          safeReasonCode: safeOperationalText(safeReasonCode, 80),
          actorReference: input.actorReference,
        },
      });
    } catch {
      const existing = await phase5Repository.retentionExecution.findUnique({ where: { executionKey: key } });
      if (existing) return existing;
      throw new RetentionError("RETENTION_EXECUTION_CONFLICT");
    }
  }
  try { return await phase5Repository.retentionExecution.create({ data: { executionKey: key, policyVersionId: String(policy.id), dataClass: input.dataClass, resourceType: input.resourceType, resourceReference: input.resourceReference, action: String(policy.action), status: ["FINANCIAL_LEDGER", "PAYMENT_METADATA", "CLAIM_EVIDENCE"].includes(input.dataClass) ? "RETAINED" : "DEFERRED", safeReasonCode: safeOperationalText("POLICY_EXECUTOR_REQUIRED", 80), actorReference: input.actorReference } }); } catch { const existing = await phase5Repository.retentionExecution.findUnique({ where: { executionKey: key } }); if (existing) return existing; throw new RetentionError("RETENTION_EXECUTION_CONFLICT"); }
}
