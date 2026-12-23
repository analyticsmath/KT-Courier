/* eslint-disable @typescript-eslint/no-explicit-any */
import { isDeepStrictEqual } from "node:util";
import { db, runSerializableTransaction } from "@/lib/db";
import { MARKETING_CHANNELS, setMarketingPreference } from "@/lib/privacy/preference.service";
import { evaluateRetentionHolds, type HoldEvaluationResult } from "@/lib/retention/hold-evaluator";
import { phase5Reference, phase5Repository, safeOperationalText } from "@/lib/operations/phase5-repository";
import { recordAdminActivity } from "./admin-activity.service";
import { allowedPrivacyTransitions, requiresPrivacyIdentityVerification, PRIVACY_EXPORT_CATEGORIES, parsePrivacyExportCategories, requestedPrivacyExportCategories, type PrivacyExportCategory, type PrivacyExportReview, type PrivacyRequestStatus } from "@/lib/privacy/request-workflow";
export { PRIVACY_REQUEST_STATUSES } from "@/lib/privacy/request-workflow";

export const PRIVACY_REQUEST_TYPES = ["ACCESS", "CORRECTION", "DELETION_OR_ANONYMISATION", "OBJECTION", "CONSENT_WITHDRAWAL", "PORTABILITY"] as const;
export type PrivacyRequestType = (typeof PRIVACY_REQUEST_TYPES)[number];

export class PrivacyRequestError extends Error { constructor(readonly code: string, message = code) { super(message); this.name = "PrivacyRequestError"; } }
type PrivacyRequestAuthorityRecord = Record<string, unknown> & {
  id: string;
  publicReference: string;
  requesterUserId: string | null;
  requestType: string;
  status: string;
  identityVerificationStatus: string;
  decision: string | null;
};
type PrivacyRequestAuthorityDetail = PrivacyRequestAuthorityRecord & {
  events: Record<string, unknown>[];
  executionPlan: Record<string, unknown> | null;
  holdEvaluationSummary: HoldEvaluationResult | null;
};

function readPrivacyRequestAuthority(record: Record<string, unknown>): PrivacyRequestAuthorityRecord {
  if (typeof record.id !== "string" || record.id.length === 0 || typeof record.publicReference !== "string" || record.publicReference.length === 0 || typeof record.requestType !== "string" || typeof record.status !== "string" || typeof record.identityVerificationStatus !== "string") {
    throw new PrivacyRequestError("PRIVACY_REQUEST_INVALID_PROJECTION");
  }
  if (record.requesterUserId !== null && typeof record.requesterUserId !== "string") {
    throw new PrivacyRequestError("PRIVACY_REQUEST_INVALID_PROJECTION");
  }
  if (record.decision !== null && record.decision !== undefined && typeof record.decision !== "string") {
    throw new PrivacyRequestError("PRIVACY_REQUEST_INVALID_PROJECTION");
  }

  return {
    ...record,
    id: record.id,
    publicReference: record.publicReference,
    requesterUserId: record.requesterUserId ?? null,
    requestType: record.requestType,
    status: record.status,
    identityVerificationStatus: record.identityVerificationStatus,
    decision: record.decision === undefined ? null : record.decision,
  };
}
const activeStatuses = ["SUBMITTED", "IDENTITY_VERIFICATION_REQUIRED", "UNDER_REVIEW", "APPROVED", "PARTIALLY_APPROVED", "PROCESSING", "RECEIVED", "VERIFIED", "IN_REVIEW", "FULFILMENT_IN_PROGRESS"];

type PrivacyWriteRepository = Pick<typeof phase5Repository, "privacyRequest" | "privacyRequestEvent" | "privacyRequestExecutionPlan">;
async function withPrivacyWriteTransaction<T>(operationName: string, work: (repository: PrivacyWriteRepository) => Promise<T>): Promise<T> {
  if (process.env.PHASE5_REPOSITORY_USE_MEMORY === "true") {
    if (process.env.NODE_ENV !== "test" || process.env.PHASE5_REPOSITORY_TEST_MEMORY !== "true") throw new Error("The in-memory privacy repository is restricted to explicitly opted-in tests.");
    return work(phase5Repository);
  }
  return runSerializableTransaction(tx => work(tx as unknown as PrivacyWriteRepository), { operationName });
}

function normalizedType(type: string): PrivacyRequestType { return type === "DELETION" ? "DELETION_OR_ANONYMISATION" : type as PrivacyRequestType; }
function needsVerification(type: PrivacyRequestType) { return requiresPrivacyIdentityVerification(type); }
function deletionPlan(userId: string) {
  return { subjectReference: userId, generatedBy: "privacy-request-service", domains: [
    { dataClass: "ACCOUNT_PROFILE", action: "ANONYMIZE", reason: "CURRENT_ACCOUNT_IDENTITY" },
    { dataClass: "CUSTOMER_ADDRESS", action: "ANONYMIZE", reason: "CURRENT_CONTACT_DATA" },
    { dataClass: "MARKETING_PREFERENCE_HISTORY", action: "RETAIN", reason: "CONSENT_EVIDENCE" },
    { dataClass: "LEGAL_ACCEPTANCE_EVIDENCE", action: "RETAIN", reason: "LEGAL_EVIDENCE" },
    { dataClass: "PRIVATE_MEDIA", action: "MANUAL_REVIEW", reason: "POLICY_AND_HOLD_REQUIRED" },
    { dataClass: "CLAIM_EVIDENCE", action: "RETAIN", reason: "CLAIM_OR_DISPUTE_PRESERVATION" },
    { dataClass: "PAYMENT_METADATA", action: "PSEUDONYMIZE", reason: "FINANCIAL_INTEGRITY" },
    { dataClass: "FINANCIAL_LEDGER", action: "RETAIN", reason: "IMMUTABLE_ECONOMIC_RECORD" },
    { dataClass: "LOCATION_DATA", action: "DELETE", reason: "SUBJECT_TO_RETENTION_POLICY" },
  ] };
}
export function classifyCorrectionRequest(scope: string[]) {
  return scope.map((field) => ({ field, classification: ["name", "phone", "address", "profile"].includes(field) ? "MUTABLE_CURRENT_DATA" : ["order", "payment", "ledger", "refund"].includes(field) ? "IMMUTABLE_HISTORICAL_EVIDENCE" : ["customer_note", "delivery_note"].includes(field) ? "ADMINISTRATIVELY_CORRECTABLE_METADATA" : "UNSUPPORTED_LEGAL_REVIEW_REQUIRED" }));
}

export async function listPrivacyRequests() { return phase5Repository.privacyRequest.findMany({ orderBy: { createdAt: "desc" }, take: 100 }); }
export async function listOwnPrivacyRequests(userId: string) { return phase5Repository.privacyRequest.findMany({ where: { requesterUserId: userId }, orderBy: { createdAt: "desc" }, take: 100 }); }

async function getPrivacyRequestAuthority(publicReference: string, ownerUserId?: string): Promise<PrivacyRequestAuthorityDetail | null> {
  const rawRequest = await phase5Repository.privacyRequest.findUnique({ where: { publicReference } });
  if (!rawRequest) return null;
  const request = readPrivacyRequestAuthority(rawRequest);
  if (ownerUserId && request.requesterUserId !== ownerUserId) throw new PrivacyRequestError("PRIVACY_REQUEST_NOT_OWNER");
  const [events, plan] = await Promise.all([
    phase5Repository.privacyRequestEvent.findMany({ where: { privacyRequestId: String(request.id) }, orderBy: { createdAt: "asc" } }).catch(() => []),
    phase5Repository.privacyRequestExecutionPlan.findUnique({ where: { privacyRequestId: String(request.id) } }).catch(() => null),
  ]);
  const holdEvaluationSummary = request.requesterUserId ? await evaluateRetentionHolds({ subjectType: "User", subjectReference: String(request.requesterUserId) }) : null;
  return { ...request, events, executionPlan: plan, holdEvaluationSummary };
}

export async function getPrivacyRequest(publicReference: string, ownerUserId?: string) {
  const request = await getPrivacyRequestAuthority(publicReference, ownerUserId);
  if (!request) return null;
  const publicRequest = { ...request };
  delete (publicRequest as { id?: unknown }).id;
  return publicRequest;
}

export async function createPrivacyRequest(input: { requesterUserId: string; requestType: PrivacyRequestType; scope?: string[]; requestContext?: Record<string, unknown>; operationId: string }) {
  const scope = input.scope ?? [];
  if (scope.length > 20 || scope.some(s => typeof s !== "string" || s.length > 2000 || !s.trim())) throw new PrivacyRequestError("PRIVACY_SCOPE_INVALID");
  const requestContext = input.requestType === "CORRECTION" ? { ...(input.requestContext ?? {}), correctionClassification: classifyCorrectionRequest(scope) } : input.requestContext ?? null;
  return withPrivacyWriteTransaction("privacy_request_create", async repository => {
    const replay = await repository.privacyRequest.findUnique({ where: { operationId: input.operationId } });
    if (replay) {
      if (replay.requesterUserId !== input.requesterUserId || replay.requestType !== input.requestType ||
          !isDeepStrictEqual(replay.scope, scope) || !isDeepStrictEqual(replay.requestContext, requestContext)) {
        throw new PrivacyRequestError("PRIVACY_REQUEST_OPERATION_CONFLICT");
      }
      return replay;
    }
    const existing = await repository.privacyRequest.findFirst({ where: { requesterUserId: input.requesterUserId, requestType: input.requestType, status: { in: activeStatuses } } });
    if (existing) throw new PrivacyRequestError("PRIVACY_REQUEST_DUPLICATE", "An equivalent privacy request is already active.");
    const status = needsVerification(input.requestType) ? "IDENTITY_VERIFICATION_REQUIRED" : "SUBMITTED";
    const request = await repository.privacyRequest.create({ data: { publicReference: phase5Reference("DSAR"), requesterUserId: input.requesterUserId, requestType: input.requestType, scope, requestContext, operationId: input.operationId, status, identityVerificationStatus: needsVerification(input.requestType) ? "REQUIRED" : "AUTHENTICATED" } });
    await repository.privacyRequestEvent.create({ data: { privacyRequestId: String(request.id), operationId: `${input.operationId}:SUBMITTED`, eventType: status, safeReasonCode: "SELF_SERVICE_SUBMISSION", actorUserId: input.requesterUserId } });
    if (input.requestType === "DELETION_OR_ANONYMISATION") await repository.privacyRequestExecutionPlan.create({ data: { privacyRequestId: String(request.id), policySnapshot: deletionPlan(input.requesterUserId) } });
    return request;
  });
}

export async function cancelOwnPrivacyRequest(input: { userId: string; publicReference: string; operationId: string }) {
  const request = await getPrivacyRequestAuthority(input.publicReference, input.userId);
  if (!request) throw new PrivacyRequestError("PRIVACY_REQUEST_NOT_FOUND");
  return transitionPrivacyRequest({ actorUserId: input.userId, publicReference: input.publicReference, nextStatus: "CANCELLED", reasonCode: "REQUESTER_CANCELLED", operationId: input.operationId, requesterCancellation: true });
}

export async function transitionPrivacyRequest(input: { actorUserId: string; publicReference: string; nextStatus: PrivacyRequestStatus; reasonCode: string; identityVerified?: boolean; operationId: string; requesterCancellation?: boolean; closureEvidenceReference?: string; closureAttested?: boolean; exportReview?: PrivacyExportReview }) {
  const result = await withPrivacyWriteTransaction("privacy_request_transition", async repository => {
    const rawRequest = await repository.privacyRequest.findUnique({ where: { publicReference: input.publicReference } });
    if (!rawRequest) throw new PrivacyRequestError("PRIVACY_REQUEST_NOT_FOUND");
    const request = readPrivacyRequestAuthority(rawRequest);
    if (input.requesterCancellation && request.requesterUserId !== input.actorUserId) throw new PrivacyRequestError("PRIVACY_REQUEST_NOT_OWNER");
    const isDeletionClosure = input.nextStatus === "COMPLETED" && normalizedType(request.requestType) === "DELETION_OR_ANONYMISATION";
    const evidenceReference = input.closureEvidenceReference?.trim();
    if (isDeletionClosure && (!input.closureAttested || !evidenceReference || !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/.test(evidenceReference))) {
      throw new PrivacyRequestError("PRIVACY_DELETION_OUTCOME_EVIDENCE_REQUIRED");
    }
    const outcome = isDeletionClosure ? `REVIEWED_OUTCOME:${evidenceReference}` : safeOperationalText(input.reasonCode, 160);
    const isExportDecision = ["ACCESS", "PORTABILITY"].includes(request.requestType) && ["APPROVED", "PARTIALLY_APPROVED"].includes(input.nextStatus);
    let review: PrivacyExportReview | undefined;
    if (isExportDecision) {
      const requested = requestedPrivacyExportCategories(request.scope);
      const categories = input.exportReview ? parsePrivacyExportCategories(input.exportReview.categories) :
        input.nextStatus === "APPROVED" && !(request.requestContext && typeof request.requestContext === "object" && "details" in request.requestContext) ? requested : null;
      const supplementaryReference = input.exportReview?.supplementaryReference?.trim();
      if (!categories || (requested && categories.some(c => !requested.includes(c))) ||
          (supplementaryReference && !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/.test(supplementaryReference)) ||
          (!categories.length && !supplementaryReference) ||
          (!requested && !supplementaryReference) ||
          (input.nextStatus === "APPROVED" && requested && categories.length !== requested.length && !supplementaryReference) ||
          (input.nextStatus === "PARTIALLY_APPROVED" && requested && categories.length === requested.length && !supplementaryReference)) throw new PrivacyRequestError("PRIVACY_EXPORT_REVIEW_REQUIRED");
      review = { categories, ...(supplementaryReference ? { supplementaryReference } : {}) };
    }
    const replay = await repository.privacyRequestEvent.findUnique({ where: { operationId: input.operationId } });
    if (replay) {
      if (replay.privacyRequestId !== request.id || replay.actorUserId !== input.actorUserId ||
          replay.eventType !== input.nextStatus || (review && !isDeepStrictEqual(request.exportReview, review)) || replay.safeReasonCode !== safeOperationalText(input.reasonCode, 80) || (isDeletionClosure && request.safeOutcome !== outcome)) {
        throw new PrivacyRequestError("PRIVACY_REQUEST_OPERATION_CONFLICT");
      }
      return { request, changed: false };
    }
    if (!allowedPrivacyTransitions(request.status).includes(input.nextStatus)) throw new PrivacyRequestError("PRIVACY_REQUEST_INVALID_TRANSITION");
    if (["UNDER_REVIEW", "APPROVED", "PARTIALLY_APPROVED", "PROCESSING", "COMPLETED"].includes(input.nextStatus) && needsVerification(normalizedType(String(request.requestType))) && request.identityVerificationStatus !== "VERIFIED" && !(input.nextStatus === "UNDER_REVIEW" && input.identityVerified)) throw new PrivacyRequestError("PRIVACY_IDENTITY_VERIFICATION_REQUIRED");
    if (isDeletionClosure) {
      if (!request.requesterUserId || !["APPROVED", "PARTIALLY_APPROVED"].includes(request.decision ?? "")) throw new PrivacyRequestError("PRIVACY_DELETION_DECISION_REQUIRED");
      const hold = await evaluateRetentionHolds({ subjectType: "User", subjectReference: request.requesterUserId });
      if (hold.activeHoldReason === "RETENTION_HOLD_LOOKUP_UNAVAILABLE" || (hold.hasHold && request.decision !== "PARTIALLY_APPROVED")) throw new PrivacyRequestError("PRIVACY_DELETION_HOLD_REVIEW_REQUIRED");
      const plan = await repository.privacyRequestExecutionPlan.findUnique({ where: { privacyRequestId: request.id } });
      if (!plan) throw new PrivacyRequestError("PRIVACY_DELETION_PLAN_REQUIRED");
      await repository.privacyRequestExecutionPlan.update({ where: { privacyRequestId: request.id }, data: { executionState: "REVIEWED_OUTCOME_RECORDED" } });
    }
    const decision = ["APPROVED", "PARTIALLY_APPROVED", "REJECTED"].includes(input.nextStatus) ? input.nextStatus : null;
    const updated = await repository.privacyRequest.update({ where: { id: String(request.id) }, data: { status: input.nextStatus, ...(input.identityVerified && needsVerification(normalizedType(String(request.requestType))) && input.nextStatus === "UNDER_REVIEW" ? { identityVerificationStatus: "VERIFIED" } : {}), ...(review ? { exportReview: review } : {}), ...(decision ? { decision, decisionReason: safeOperationalText(input.reasonCode, 160), reviewedAt: new Date() } : {}), ...(input.nextStatus === "COMPLETED" ? { completedAt: new Date(), safeOutcome: outcome } : {}) } });
    await repository.privacyRequestEvent.create({ data: { privacyRequestId: String(request.id), operationId: input.operationId, eventType: input.nextStatus, safeReasonCode: safeOperationalText(input.reasonCode, 80), actorUserId: input.actorUserId } });
    return { request: updated, changed: true };
  });
  if (result.changed) await recordAdminActivity({ actorUserId: input.actorUserId, action: "STATUS_CHANGE", entityType: "PrivacyRequest", entityId: String(result.request.id), message: "Updated controlled privacy request lifecycle", metadata: { nextStatus: input.nextStatus, reasonCode: safeOperationalText(input.reasonCode, 80) } });
  return result.request;
}

export async function processConsentWithdrawal(input: { actorUserId: string; publicReference: string; operationId: string }) {
  const request = await getPrivacyRequestAuthority(input.publicReference); if (!request || request.requesterUserId !== input.actorUserId) throw new PrivacyRequestError("PRIVACY_REQUEST_NOT_OWNER");
  if (normalizedType(String(request.requestType)) !== "CONSENT_WITHDRAWAL") throw new PrivacyRequestError("PRIVACY_REQUEST_INVALID_TRANSITION");
  await Promise.all(MARKETING_CHANNELS.map((channel) => setMarketingPreference({ userId: input.actorUserId, channel, optedIn: false, source: "PRIVACY_REQUEST", operationId: `${input.operationId}:${channel}` })));
  await transitionPrivacyRequest({ actorUserId: input.actorUserId, publicReference: input.publicReference, nextStatus: "UNDER_REVIEW", reasonCode: "CANONICAL_CONSENT_WITHDRAWAL_REVIEW", operationId: `${input.operationId}:REVIEW` });
  await transitionPrivacyRequest({ actorUserId: input.actorUserId, publicReference: input.publicReference, nextStatus: "APPROVED", reasonCode: "CANONICAL_CONSENT_WITHDRAWAL_APPROVED", operationId: `${input.operationId}:APPROVED` });
  await transitionPrivacyRequest({ actorUserId: input.actorUserId, publicReference: input.publicReference, nextStatus: "PROCESSING", reasonCode: "CANONICAL_CONSENT_WITHDRAWAL_PROCESSING", operationId: `${input.operationId}:PROCESSING` });
  return transitionPrivacyRequest({ actorUserId: input.actorUserId, publicReference: input.publicReference, nextStatus: "COMPLETED", reasonCode: "CANONICAL_MARKETING_CONSENT_WITHDRAWN", operationId: `${input.operationId}:COMPLETED` });
}

export async function buildPrivacyExport(userId: string, categories: readonly PrivacyExportCategory[] = PRIVACY_EXPORT_CATEGORIES) {
  // The output is generated from current data, within one consistent database
  // snapshot. It includes only reviewed categories and own-record projections.
  return runSerializableTransaction(async client => {
    const generatedAt = new Date().toISOString();
    const data: Record<string, unknown> = { schemaVersion: "privacy-export-v2", generatedAt, contentMode: "REGENERATED_CURRENT_DATA", categories };
    const add = async (category: PrivacyExportCategory, load: () => Promise<unknown>) => {
      if (categories.includes(category)) data[category] = await load();
    };
    await Promise.all([
      add("profile", () => client.user.findUnique({ where: { id: userId }, select: { id: true, email: true, name: true, phone: true, createdAt: true } })),
      add("addresses", () => client.address.findMany({ where: { userId }, select: { id: true, label: true, line1: true, city: true, postalCode: true } })),
      add("orders", () => client.order.findMany({ where: { customerId: userId, marketplaceStoreOrderBridge: null }, select: { orderNumber: true, status: true, createdAt: true, priceEstimate: true } })),
      add("marketplacePurchases", () => client.marketplaceOrder.findMany({ where: { customerUserId: userId }, select: { publicReference: true, status: true, createdAt: true, currency: true, merchandiseSubtotal: true, modifierSubtotal: true, deliveryFeeTotal: true, promotionDiscount: true, grandTotal: true, storeOrders: { select: { publicReference: true, status: true, groupTotal: true, deliveryFee: true, lines: {select: { title: true, variantTitle: true, quantity: true, effectiveUnitPrice: true, lineTotal: true }} } } } })),
      add("wallet", () => client.wallet.findMany({ where: { ownerId: userId, ownerType: "CUSTOMER" }, select: { currency: true, availableBalance: true, pendingBalance: true, lockedBalance: true, transactions: { select: { direction: true, type: true, status: true, amount: true, currency: true, createdAt: true, postedAt: true } } } })),
      add("reviews", async () => ({
        deliveries: await client.deliveryReview.findMany({ where: { authorUserId: userId }, select: { rating: true, body: true, createdAt: true } }),
        stores: await client.marketplaceStoreReview.findMany({ where: { marketplaceStoreOrder: { marketplaceOrder: { customerUserId: userId } } }, select: { rating: true, body: true, createdAt: true } }),
        products: await client.marketplaceProductReview.findMany({ where: { orderLine: { marketplaceStoreOrder: { marketplaceOrder: { customerUserId: userId } } } }, select: { rating: true, body: true, createdAt: true } }),
      })),
      add("supportMessages", () => client.platformConversationMessage.findMany({ where: { senderUserId: userId }, select: { body: true, createdAt: true } })),
      add("preferences", () => client.notificationConsentRecord.findMany({ where: { userId }, select: { channel: true, purpose: true, status: true, updatedAt: true } })),
      add("privacyRequests", () => client.privacyRequest.findMany({ where: { requesterUserId: userId }, select: { publicReference: true, requestType: true, status: true, createdAt: true } })),
      add("legalAcceptances", () => client.legalDocumentAcceptance.findMany({ where: { userId }, select: { acceptedAt: true, evidenceType: true, documentVersion: { select: { publicReference: true, documentType: true, version: true } } } })),
    ]);
    return data;
  }, { operationName: "privacy_export_scoped" });
}
