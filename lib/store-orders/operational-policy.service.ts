import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { assertDistinctStoreOrderPolicyActivator } from "@/lib/store-orders/operational-policy-approval";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { StoreOrderError, assertStoreOrder } from "@/lib/store-orders/errors";
import { operationalPolicyBounds } from "@/lib/store-orders/store-order.service";
import { assertStoreOrderProductionReady } from "@/lib/store-orders/production-lock";
import { bumpGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";

const reference = () => `sopolicy_${randomUUID().replaceAll("-", "")}`;
export type OperationalPolicyInput = Readonly<{
  name: string;
  versionNumber: number;
  acceptanceWindowSeconds: number;
  customerDecisionWindowSeconds: number;
  maximumPrepMinutes: number;
  maximumPrepExtensionMinutes: number;
  maximumIssueCount: number;
  maximumSubstitutionProposalsPerLine: number;
  substitutionMode: "REFUND_ONLY" | "CUSTOMER_APPROVAL_REQUIRED" | "PREAPPROVED_CHOICES_ONLY";
  effectiveFrom: Date;
  effectiveUntil?: Date | null;
}>;

function draftData(input: OperationalPolicyInput): Prisma.StoreOrderOperationalPolicyCreateInput {
  assertStoreOrder(Number.isFinite(input.effectiveFrom.getTime()) && ["REFUND_ONLY", "CUSTOMER_APPROVAL_REQUIRED", "PREAPPROVED_CHOICES_ONLY"].includes(input.substitutionMode), "STORE_ORDER_POLICY_INVALID", "Check the start time and substitution rule.");
  operationalPolicyBounds(input);
  assertStoreOrder(input.name.trim().length >= 3 && input.name.trim().length <= 120 && Number.isInteger(input.versionNumber) && input.versionNumber > 0, "STORE_ORDER_POLICY_INVALID", "Policy name and version are invalid.");
  assertStoreOrder(!input.effectiveUntil || input.effectiveUntil > input.effectiveFrom, "STORE_ORDER_POLICY_INVALID", "Policy effective interval is invalid.");
  return { publicReference: reference(), name: input.name.trim(), versionNumber: input.versionNumber, status: "DRAFT", acceptanceWindowSeconds: input.acceptanceWindowSeconds, customerDecisionWindowSeconds: input.customerDecisionWindowSeconds, maximumPrepMinutes: input.maximumPrepMinutes, maximumPrepExtensionMinutes: input.maximumPrepExtensionMinutes, maximumIssueCount: input.maximumIssueCount, maximumSubstitutionProposalsPerLine: input.maximumSubstitutionProposalsPerLine, substitutionMode: input.substitutionMode, timeoutOutcome: "REJECT_AND_REFUND", handoffVerificationMode: "TWO_PARTY_CHALLENGE", effectiveFrom: input.effectiveFrom, effectiveUntil: input.effectiveUntil ?? null };
}

export async function createStoreOrderOperationalPolicy(input: OperationalPolicyInput) {
  return prisma.storeOrderOperationalPolicy.create({ data: draftData(input) });
}

export async function submitStoreOrderOperationalPolicy(publicReference: string) {
  const policy = await prisma.storeOrderOperationalPolicy.findUnique({ where: { publicReference } });
  assertStoreOrder(policy?.status === "DRAFT", "STORE_ORDER_POLICY_INVALID_STATE", "Only a draft policy may be submitted.");
  return prisma.storeOrderOperationalPolicy.update({ where: { id: policy.id, status: "DRAFT" }, data: { status: "UNDER_REVIEW" } });
}

export async function approveStoreOrderOperationalPolicy(input: Readonly<{ publicReference: string; approvedByUserId: string }>) {
  const policy = await prisma.storeOrderOperationalPolicy.findUnique({ where: { publicReference: input.publicReference } });
  assertStoreOrder(policy?.status === "UNDER_REVIEW", "STORE_ORDER_POLICY_INVALID_STATE", "Only a policy under review may be approved.");
  return prisma.storeOrderOperationalPolicy.update({ where: { id: policy.id, status: "UNDER_REVIEW" }, data: { status: "APPROVED", approvedByUserId: input.approvedByUserId } });
}

/** Rejection is terminal for this immutable policy version; a new draft is required. */
export async function rejectStoreOrderOperationalPolicy(input: Readonly<{ publicReference: string; rejectedByUserId: string; reasonCode: string; operationId: string }>) {
  assertStoreOrder(/^[A-Z][A-Z0-9_]{2,79}$/.test(input.reasonCode) && /^[A-Za-z0-9_-]{12,160}$/.test(input.operationId), "STORE_ORDER_POLICY_INVALID", "A structured rejection reason and operation ID are required.");
  return prisma.$transaction(async (rawTx) => {
    const policies = rawTx.storeOrderOperationalPolicy;
    const policy = await policies.findUnique({ where: { publicReference: input.publicReference } });
    assertStoreOrder(policy?.status === "UNDER_REVIEW", "STORE_ORDER_POLICY_INVALID_STATE", "Only a policy under review may be rejected.");
    const rejected = await policies.update({ where: { id: policy.id }, data: { status: "REJECTED", rejectedByUserId: input.rejectedByUserId, rejectedAt: new Date(), rejectionReasonCode: input.reasonCode } });
    const history = rawTx.storeOrderOperationalPolicyHistory;
    if (!history) throw new StoreOrderError("STORE_ORDER_SCHEMA_UNAVAILABLE", "Operational-policy history schema is unavailable.");
    await history.create({ data: { operationalPolicyId: policy.id, operationId: input.operationId, eventType: "POLICY_REJECTED", actorUserId: input.rejectedByUserId, reasonCode: input.reasonCode, safeEvidence: { priorStatus: "UNDER_REVIEW", nextStatus: "REJECTED" } } });
    return rejected;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

type Activation = Readonly<{
  activatedByUserId: string;
  testApproval?: { approved: true };
}> & (
  | { publicReference: string; ownerAction?: never; expectedActive?: string | null }
  | { ownerAction: "PUBLISH"; publicReference: string; expectedStatus: "DRAFT" | "UNDER_REVIEW"; expectedActive: string | null }
  | { ownerAction: "CREATE_AND_PUBLISH"; draft: OperationalPolicyInput; expectedActive: string | null }
);

/** Approval, replacement and checkout revalidation must commit together. */
export async function activateStoreOrderOperationalPolicy(input: Activation) {
  assertStoreOrderProductionReady("POLICY_ACTIVATION", input.testApproval);
  const actor = input.activatedByUserId;
  return prisma.$transaction(async tx => {
    const policies = tx.storeOrderOperationalPolicy;
    if (input.ownerAction) {
      assertStoreOrder(await isActiveSuperAdmin(tx, actor), "STORE_ORDER_POLICY_OWNER_REQUIRED", "Only an active Super Admin can approve and activate together.");
    }
    const active = await policies.findFirst({ where: { status: "ACTIVE" }, orderBy: [{ effectiveFrom: "desc" }, { versionNumber: "desc" }] });
    assertStoreOrder(input.expectedActive === undefined || input.expectedActive === (active?.publicReference ?? null),
      "STORE_ORDER_POLICY_CONFLICT", "The active policy changed. Refresh and check the current version before replacing it.");
    const candidate = input.ownerAction === "CREATE_AND_PUBLISH"
      ? await policies.create({ data: draftData(input.draft) })
      : await policies.findUnique({ where: { publicReference: input.publicReference } });
    assertStoreOrder(candidate, "STORE_ORDER_POLICY_NOT_FOUND", "This policy no longer exists.");
    if (input.ownerAction) {
      const expected = input.ownerAction === "PUBLISH" ? input.expectedStatus : "DRAFT";
      assertStoreOrder((candidate.status === "DRAFT" || candidate.status === "UNDER_REVIEW") && candidate.status === expected,
        "STORE_ORDER_POLICY_CONFLICT", "This version changed. Refresh and review the latest decision.");
    } else {
      assertStoreOrder(candidate.status === "APPROVED", "STORE_ORDER_POLICY_INVALID_STATE", "Only an approved policy may be activated.");
      if (candidate.approvedByUserId !== actor || !await isActiveSuperAdmin(tx, actor)) {
        assertDistinctStoreOrderPolicyActivator(candidate.approvedByUserId, actor);
      }
    }
    const now = new Date();
    assertStoreOrder(candidate.effectiveFrom <= now && (!candidate.effectiveUntil || candidate.effectiveUntil > now),
      "STORE_ORDER_POLICY_INVALID", "Activate only during the effective period. The current policy is unchanged.");
    operationalPolicyBounds(candidate);
    if (active) await policies.update({ where: { id: active.id, status: "ACTIVE" }, data: { status: "RETIRED", retiredAt: now } });
    const activated = await policies.update({
      where: { id: candidate.id, status: candidate.status },
      data: { status: "ACTIVE", approvedByUserId: input.ownerAction ? actor : candidate.approvedByUserId, activatedAt: now },
    });
    await tx.storeOrderOperationalPolicyHistory.create({ data: {
      operationalPolicyId: candidate.id, operationId: randomUUID(), actorUserId: actor,
      eventType: input.ownerAction ? "OWNER_APPROVED_AND_ACTIVATED" : "POLICY_ACTIVATED",
      safeEvidence: { priorStatus: candidate.status, nextStatus: "ACTIVE", approvedByUserId: activated.approvedByUserId,
        replacedReference: active?.publicReference ?? null },
    } });
    await bumpGlobalCommercePolicyRevision(tx, {
      actorUserId: actor, reason: `Activated store order operational policy ${candidate.publicReference}`,
    });
    return activated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
