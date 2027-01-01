import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { hasCurrentIndependentStoreReview, storeCertificationReviewSelect, type StoreCertificationReview } from "./store-certification-review";

type CommissionDecimalLike = { toString(): string } | string | number;

type CommissionRuleCandidate = Readonly<{
  id?: string;
  ruleCode?: string | null;
  allocationType?: string | null;
  beneficiaryType?: string | null;
  calculationMethod?: string | null;
  rateBasisPoints?: number | null;
  fixedAmount?: CommissionDecimalLike | null;
  minimumAmount?: CommissionDecimalLike | null;
  maximumAmount?: CommissionDecimalLike | null;
  priority?: number | null;
}>;

type CommissionPlanCandidate = Readonly<{
  subjectType: string;
  scopeKey: string;
  currency: string;
  status: string;
  basisType: string;
  effectiveFrom: Date | string;
  effectiveUntil: Date | string | null;
  calculationVersion: string;
  createdByUserId: string;
  ownerApproved?: boolean;
  approvedByUserId: string | null;
  approvedAt: Date | string | null;
  rules: readonly (CommissionRuleCandidate | unknown)[];
}>;

type CommissionCoverageInput = Readonly<{
  now: Date;
  activeStoreIds: readonly string[];
  plans: readonly CommissionPlanCandidate[];
}>;

function parseNonNegativeAmount(value: CommissionDecimalLike | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "number" ? String(value) : value.toString().trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text)) return Number.NaN;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : Number.NaN;
}

function rulesHaveValidBounds(
  rules: readonly unknown[],
  subjectType: string,
): boolean {
  if (!Array.isArray(rules) || rules.length === 0) return false;
  let totalBps = 0;
  const seenCodes = new Set<string>();
  const seenPriorities = new Set<number>();

  for (const raw of rules) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return false;
    }
    const rule = raw as CommissionRuleCandidate;

    if (rule.ruleCode !== undefined) {
      const code = typeof rule.ruleCode === "string" ? rule.ruleCode.trim().toUpperCase() : "";
      if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(code) || seenCodes.has(code)) {
        return false;
      }
      seenCodes.add(code);
    }

    if (rule.priority !== undefined) {
      if (!Number.isInteger(rule.priority) || seenPriorities.has(rule.priority!)) {
        return false;
      }
      seenPriorities.add(rule.priority!);
    }

    if (rule.allocationType != null || rule.beneficiaryType != null) {
      if (
        (rule.allocationType !== "PLATFORM_COMMISSION_REVENUE" && rule.allocationType !== "BENEFICIARY_COMMISSION_PAYABLE") ||
        (rule.beneficiaryType !== "PLATFORM" && rule.beneficiaryType !== "PROMOTER") ||
        (rule.allocationType === "PLATFORM_COMMISSION_REVENUE") !== (rule.beneficiaryType === "PLATFORM")
      ) {
        return false;
      }
      if (subjectType === "MARKETPLACE_STORE_ORDER" && rule.beneficiaryType !== "PLATFORM") {
        return false;
      }
    }

    const min = parseNonNegativeAmount(rule.minimumAmount);
    const max = parseNonNegativeAmount(rule.maximumAmount);
    if (Number.isNaN(min) || Number.isNaN(max)) return false;
    if (min !== null && max !== null && min > max) return false;

    if (rule.calculationMethod === "PERCENTAGE_BPS") {
      if (
        !Number.isInteger(rule.rateBasisPoints) ||
        rule.rateBasisPoints! < 0 ||
        rule.rateBasisPoints! > 10000 ||
        rule.fixedAmount != null
      ) {
        return false;
      }
      totalBps += rule.rateBasisPoints!;
    } else if (rule.calculationMethod === "FIXED_AMOUNT") {
      const fixed = parseNonNegativeAmount(rule.fixedAmount);
      if (fixed === null || Number.isNaN(fixed) || (rule.rateBasisPoints !== undefined && rule.rateBasisPoints !== null)) {
        return false;
      }
    } else {
      return false;
    }
  }
  return totalBps <= 10000;
}

export function isCurrentIndependentlyApprovedPlan(plan: CommissionPlanCandidate, now: Date): boolean {
  const effectiveFrom = new Date(plan.effectiveFrom).getTime();
  const effectiveUntil = plan.effectiveUntil === null ? null : new Date(plan.effectiveUntil).getTime();
  const approvedAt = plan.approvedAt === null ? null : new Date(plan.approvedAt).getTime();
  const validBasis =
    plan.subjectType === "MARKETPLACE_STORE_ORDER"
      ? plan.basisType === "ORDER_SUBTOTAL"
      : plan.basisType === "ORDER_SUBTOTAL" || plan.basisType === "ORDER_TOTAL";
  return (
    validBasis &&
    plan.currency === "ZAR" &&
    plan.status === "ACTIVE" &&
    Number.isFinite(effectiveFrom) &&
    effectiveFrom <= now.getTime() &&
    (effectiveUntil === null || (Number.isFinite(effectiveUntil) && effectiveUntil > now.getTime() && effectiveUntil > effectiveFrom)) &&
    approvedAt !== null &&
    Number.isFinite(approvedAt) &&
    approvedAt <= now.getTime() &&
    !!plan.approvedByUserId &&
    hasPolicyApproval(plan.createdByUserId, plan.approvedByUserId, plan.ownerApproved) &&
    !!plan.calculationVersion.trim() &&
    rulesHaveValidBounds(plan.rules, plan.subjectType)
  );
}

function currentIndependentlyApprovedPlans(now: Date, plans: readonly CommissionPlanCandidate[]): CommissionPlanCandidate[] {
  return plans.filter((plan) => isCurrentIndependentlyApprovedPlan(plan, now));
}

export function evaluateCourierCommissionPlanCoverage(input: Pick<CommissionCoverageInput, "now" | "plans">) {
  const courierPlans = currentIndependentlyApprovedPlans(input.now, input.plans)
    .filter((plan) => plan.subjectType === "COURIER_ORDER" && plan.scopeKey === "GLOBAL:COURIER_ORDER");
  const ready = courierPlans.length === 1;
  const reasonCode = ready
    ? "APPROVED_COURIER_COMMISSION_PLAN_CURRENT"
    : courierPlans.length > 1
      ? "COURIER_COMMISSION_SCOPE_AMBIGUOUS"
      : "COURIER_COMMISSION_PLAN_MISSING";

  return {
    ready,
    reasonCode,
    summary: ready
      ? "A current independently approved global courier commission plan covers personal parcel settlement."
      : "Require one current independently approved global courier commission plan; marketplace store plans are evaluated for their own eligible scopes.",
    evidence: { courierPlanCount: courierPlans.length },
  } as const;
}

export function evaluateMarketplaceStoreCommissionPlanCoverage(input: CommissionCoverageInput) {
  const activeStoreIds = [...new Set(input.activeStoreIds)];
  const candidates = currentIndependentlyApprovedPlans(input.now, input.plans);
  const storePlanCounts = new Map<string, number>();
  const storesWithNonNegotiatedPlans = new Set<string>();
  for (const plan of candidates) {
    if (plan.subjectType !== "MARKETPLACE_STORE_ORDER" || plan.basisType !== "ORDER_SUBTOTAL") continue;
    const match = /^STORE:(.+)$/.exec(plan.scopeKey);
    if (!match || !activeStoreIds.includes(match[1]!)) continue;
    storePlanCounts.set(match[1]!, (storePlanCounts.get(match[1]!) ?? 0) + 1);
    const rule = plan.rules[0] as CommissionRuleCandidate;
    if (plan.rules.length !== 1 || rule.beneficiaryType !== "PLATFORM" ||
        rule.allocationType !== "PLATFORM_COMMISSION_REVENUE" || rule.calculationMethod !== "PERCENTAGE_BPS" ||
        (rule.rateBasisPoints ?? 0) < 800 || (rule.rateBasisPoints ?? 0) > 1000 ||
        rule.fixedAmount != null || rule.minimumAmount != null || rule.maximumAmount != null) {
      storesWithNonNegotiatedPlans.add(match[1]!);
    }
  }

  const missingStorePlanCount = activeStoreIds.filter((id) => !storePlanCounts.has(id)).length;
  const ambiguousStorePlanCount = activeStoreIds.filter((id) => (storePlanCounts.get(id) ?? 0) > 1).length;
  const nonNegotiatedStorePlanCount = storesWithNonNegotiatedPlans.size;
  const ready = missingStorePlanCount === 0 && ambiguousStorePlanCount === 0 && nonNegotiatedStorePlanCount === 0;
  const reasonCode = ready
    ? "MARKETPLACE_COMMISSION_SCOPE_COVERAGE_CURRENT"
    : ambiguousStorePlanCount > 0
      ? "STORE_COMMISSION_SCOPE_AMBIGUOUS"
      : nonNegotiatedStorePlanCount > 0 ? "STORE_COMMISSION_RATE_REVIEW_REQUIRED" : "STORE_COMMISSION_PLAN_COVERAGE_INCOMPLETE";

  return {
    ready,
    reasonCode,
    summary: ready
      ? activeStoreIds.length > 0
        ? "Current independently approved marketplace subtotal plans cover every commercially eligible store settlement scope."
        : "No commercially eligible marketplace store settlement scope currently requires a store commission plan."
      : nonNegotiatedStorePlanCount > 0 ? "One or more active store agreements are outside the negotiated 8–10% subtotal range. Finance must review and approve new versions; historic settled orders remain unchanged."
      : "A publicly trading store requires its own current independently approved marketplace subtotal plan. Resolve that store’s agreement; onboarding and historic orders do not require a new trading agreement.",
    evidence: {
      activeStoreCount: activeStoreIds.length,
      activeStorePlanCount: activeStoreIds.filter((id) => storePlanCounts.get(id) === 1).length,
      missingStorePlanCount,
      ambiguousStorePlanCount,
      nonNegotiatedStorePlanCount,
    },
  } as const;
}

export function evaluateCommissionPlanCoverage(input: CommissionCoverageInput) {
  const courier = evaluateCourierCommissionPlanCoverage(input);
  const marketplace = evaluateMarketplaceStoreCommissionPlanCoverage(input);
  const ready = courier.ready && marketplace.ready;

  return {
    ready,
    reasonCode: ready
      ? "APPROVED_COMMISSION_SCOPE_COVERAGE_CURRENT"
      : !courier.ready
        ? courier.reasonCode
        : marketplace.reasonCode,
    summary: ready
      ? "Current independently approved courier and active-store commission plans cover launch settlement scopes."
      : "Require one current independently approved global courier plan and one current marketplace subtotal plan for every active store; drafts and unrelated scopes do not count.",
    evidence: {
      ...marketplace.evidence,
      courierPlanCount: courier.evidence.courierPlanCount,
    },
  } as const;
}

type MarketplaceEligibilityStoreReader = Readonly<{
  store: {
    findMany: (args: {
      where?: {
        status?: "ACTIVE";
        isQaAcceptance?: boolean;
        checkoutCertification?: { is?: { status: "APPROVED"; approvedAt: { not: null; lte: Date }; expiresAt: { gt: Date } } };
        storefrontDocument?: { is?: { publicStatus: "ACTIVE"; publishedOfferCount: { gt: number } } };
      };
      select: { id: true; checkoutCertification: { select: typeof storeCertificationReviewSelect } };
    }) => Promise<Array<{ id: string; checkoutCertification: StoreCertificationReview | null }>>;
    count?: (args: { where?: { status?: "ACTIVE"; isQaAcceptance?: boolean } }) => Promise<number>;
  };
}>;

/**
 * Resolves approved non-QA stores that are commercially selling or eligible for
 * storefront publication, distinct from ordinary active business courier accounts.
 * Uncertified vendors and draft catalog activity remain in their onboarding queue;
 * old paid orders use frozen commission evidence, not new-plan eligibility.
 */
export async function loadCommerciallyEligibleMarketplaceStoreIds(
  db: MarketplaceEligibilityStoreReader,
  now = new Date(),
): Promise<{
  commerciallyEligibleStoreIds: string[];
  activeBusinessAccountCount: number | null;
}> {
  const [eligibleStores, activeBusinessAccountCount] = await Promise.all([
    db.store.findMany({
      where: {
        status: "ACTIVE",
        isQaAcceptance: false,
        checkoutCertification: { is: { status: "APPROVED", approvedAt: { not: null, lte: now }, expiresAt: { gt: now } } },
        storefrontDocument: { is: { publicStatus: "ACTIVE", publishedOfferCount: { gt: 0 } } },
      },
      select: { id: true, checkoutCertification: { select: storeCertificationReviewSelect } },
    }),
    typeof db.store.count === "function"
      ? db.store.count({ where: { status: "ACTIVE", isQaAcceptance: false } })
      : Promise.resolve(null),
  ]);

  return {
    commerciallyEligibleStoreIds: [...new Set(eligibleStores.filter(store => hasCurrentIndependentStoreReview(store.checkoutCertification, now)).map(store => store.id))],
    activeBusinessAccountCount,
  };
}
