// Shared policy used by the service and both role-specific workbenches.
// Keep legacy statuses readable, but never send them as new transition values.
export const PRIVACY_REQUEST_STATUSES = ["SUBMITTED", "IDENTITY_VERIFICATION_REQUIRED", "UNDER_REVIEW", "APPROVED", "PARTIALLY_APPROVED", "REJECTED", "PROCESSING", "COMPLETED", "CANCELLED"] as const;
export type PrivacyRequestStatus = (typeof PRIVACY_REQUEST_STATUSES)[number];
const transitions: Record<PrivacyRequestStatus, readonly PrivacyRequestStatus[]> = {
  SUBMITTED: ["IDENTITY_VERIFICATION_REQUIRED", "UNDER_REVIEW", "CANCELLED"],
  IDENTITY_VERIFICATION_REQUIRED: ["UNDER_REVIEW", "REJECTED", "CANCELLED"],
  UNDER_REVIEW: ["APPROVED", "PARTIALLY_APPROVED", "REJECTED"],
  APPROVED: ["PROCESSING"],
  PARTIALLY_APPROVED: ["PROCESSING"],
  REJECTED: [],
  PROCESSING: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: [],
};
export function normalizePrivacyStatus(status: string): string {
  const legacy: Record<string, string> = { RECEIVED: "SUBMITTED", IN_REVIEW: "UNDER_REVIEW", FULFILMENT_IN_PROGRESS: "PROCESSING", REJECTED_WITH_REASON: "REJECTED" };
  return legacy[status] ?? status;
}
export function allowedPrivacyTransitions(status: string): readonly PrivacyRequestStatus[] {
  return transitions[normalizePrivacyStatus(status) as PrivacyRequestStatus] ?? [];
}
export function requiresPrivacyIdentityVerification(requestType: string): boolean {
  return ["ACCESS", "PORTABILITY", "DELETION", "DELETION_OR_ANONYMISATION"].includes(requestType);
}

/** Free-text or domain-specific requests need individual scope review.
 * A general deletion request with an empty scope can use the narrow profile
 * operation; never interpret arbitrary customer text as whole-account consent.
 */
export function isGeneralPrivacyDeletionScope(scope: unknown): boolean {
  return Array.isArray(scope) && scope.length === 0;
}

export const PRIVACY_EXPORT_CATEGORIES = ["profile", "addresses", "orders", "marketplacePurchases", "wallet", "reviews", "supportMessages", "preferences", "privacyRequests", "legalAcceptances"] as const;
export type PrivacyExportCategory = typeof PRIVACY_EXPORT_CATEGORIES[number];
export const PRIVACY_EXPORT_LABELS: Record<PrivacyExportCategory, string> = {
  profile: "Account profile", addresses: "Saved addresses", orders: "Direct parcel bookings",
  marketplacePurchases: "Marketplace purchases", wallet: "Wallet and transactions", reviews: "My reviews",
  supportMessages: "My support messages", preferences: "Communication preferences", privacyRequests: "Privacy requests", legalAcceptances: "Legal acceptances",
};
export function parsePrivacyExportCategories(scope: unknown): PrivacyExportCategory[] | null {
  if (!Array.isArray(scope) || !scope.every(x => typeof x === "string" && (PRIVACY_EXPORT_CATEGORIES as readonly string[]).includes(x)) || new Set(scope).size !== scope.length) return null;
  return scope as PrivacyExportCategory[];
}
/** Older general requests may use the standard extract; historic free text is
 * never silently interpreted as authorisation to export unrelated records. */
export function requestedPrivacyExportCategories(scope: unknown): PrivacyExportCategory[] | null {
  if (scope === undefined || scope === null || (Array.isArray(scope) && scope.length === 0)) return [...PRIVACY_EXPORT_CATEGORIES];
  return parsePrivacyExportCategories(scope);
}
export type PrivacyExportReview = { categories: PrivacyExportCategory[]; supplementaryReference?: string };
export function approvedPrivacyExportCategories(request: {scope?: unknown; decision?: unknown; exportReview?: unknown; requestContext?: unknown}): PrivacyExportCategory[] | null {
  const requested = requestedPrivacyExportCategories(request.scope);
  if (request.exportReview && typeof request.exportReview === "object" && "categories" in request.exportReview) {
    const categories = parsePrivacyExportCategories(request.exportReview.categories);
    return categories && (requested === null || categories.every(c => requested.includes(c))) ? categories : null;
  }
  return request.decision === "APPROVED" && !(request.requestContext && typeof request.requestContext === "object" && "details" in request.requestContext) ? requested : null;
}

// Exports are generated on demand from a narrow customer-owned projection.
// An approval is not indefinite permission to retrieve newly changed data.
export const PRIVACY_EXPORT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export type PrivacyExportAuthority = {
  requestType: unknown; status: unknown; identityVerificationStatus: unknown;
  decision: unknown; completedAt?: unknown; scope?: unknown; exportReview?: unknown; requestContext?: unknown;
};
export function privacyExportExpiry(request: PrivacyExportAuthority): Date | null {
  if (!["ACCESS","PORTABILITY"].includes(String(request.requestType)) ||
      request.status !== "COMPLETED" || request.identityVerificationStatus !== "VERIFIED" ||
      !["APPROVED", "PARTIALLY_APPROVED"].includes(String(request.decision)) ||
      !approvedPrivacyExportCategories(request)?.length) return null;
  const completedAt = request.completedAt instanceof Date ? request.completedAt.getTime() : typeof request.completedAt === "string" ? Date.parse(request.completedAt) : NaN;
  if (!Number.isFinite(completedAt)) return null;
  return new Date(completedAt + PRIVACY_EXPORT_WINDOW_MS);
}
export function canDownloadPrivacyExport(request: PrivacyExportAuthority, now = new Date()): boolean {
  const expiry = privacyExportExpiry(request);
  return Boolean(expiry && expiry.getTime() > now.getTime() && expiry.getTime() - PRIVACY_EXPORT_WINDOW_MS <= now.getTime());
}

/** Self-service clients do not need internal actor IDs, review notes or execution plans. */
export function ownPrivacyRequestDto(record: Record<string, unknown>) {
  return {
    id: record.publicReference,
    publicReference: record.publicReference,
    requestType: record.requestType,
    status: record.status,
    identityVerificationStatus: record.identityVerificationStatus,
    decision: record.decision ?? null,
    createdAt: record.createdAt,
    completedAt: record.completedAt ?? null,
    ...(["ACCESS", "PORTABILITY"].includes(String(record.requestType)) ? {
      scope: requestedPrivacyExportCategories(record.scope) ?? ["MANUAL_REVIEW"],
      exportReview: { categories: approvedPrivacyExportCategories(record) ?? [] },
    } : {}),
  };
}
