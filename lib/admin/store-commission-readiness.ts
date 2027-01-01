import { evaluateMarketplaceStoreCommissionPlanCoverage, isCurrentIndependentlyApprovedPlan } from "@/lib/production-readiness/commission-plan-coverage";
import { isDisposableBrowserValidationAllowed } from "@/lib/testing/safe-postgres-validator";
import { isActualProductionInstance } from "@/lib/promotions/production-lock";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

type PlanEvidence = Parameters<typeof evaluateMarketplaceStoreCommissionPlanCoverage>[0]["plans"][number] & Readonly<{
  id: string;
  publicReference: string;
  versionNumber: number;
  status: string;
  approvedAt: Date | null;
  effectiveFrom: Date;
  effectiveUntil: Date | null;
}>;
type EntitlementRestriction = Readonly<{ planReference: string | null; planVersion: number | null }> | null;

export type StoreCommissionReadiness = Readonly<{
  ready: boolean;
  status: "READY" | "MISSING" | "NOT_APPROVED" | "APPROVED_NOT_ACTIVE" |
    "OUTSIDE_EFFECTIVE_PERIOD" | "ENTITLEMENT_MISMATCH" | "AGREEMENT_INVALID" | "AMBIGUOUS";
  planId: string | null;
  planReference: string | null;
}>;

function result(status: StoreCommissionReadiness["status"], plan?: PlanEvidence): StoreCommissionReadiness {
  return Object.freeze({ status, ready: status === "READY", planId: plan?.id ?? null, planReference: plan?.publicReference ?? null });
}

/** Read-only projection of the same store, approval, period, rule and
 * subscription-entitlement constraints required by settlement review.
 * Never invent a commission or permit checkout based on a draft.
 */
export function classifyStoreCommissionReadiness(
  plans: readonly PlanEvidence[],
  entitlement: EntitlementRestriction,
  at: Date = new Date(),
  allowIsolatedSettlementFixture = false,
): StoreCommissionReadiness {
  if (!plans.length) return result("MISSING");
  const byVersion = [...plans].sort((a, b) => b.versionNumber - a.versionNumber);
  const mostRecent = byVersion[0]!;
  const effective = plans.filter(plan =>
    plan.status === "ACTIVE" && Boolean(plan.approvedAt) && plan.rules.length > 0 &&
    plan.effectiveFrom <= at && (plan.effectiveUntil === null || plan.effectiveUntil > at));
  if (!effective.length) {
    // A historical ACTIVE row can outlive its effective window. Send the
    // operator to the replacement instead of repeatedly opening expired terms.
    const actionable = byVersion.find(plan => ["DRAFT", "UNDER_REVIEW", "APPROVED"].includes(plan.status) &&
      (!plan.effectiveUntil || plan.effectiveUntil > at));
    if (actionable) return result(actionable.status === "APPROVED" ? "APPROVED_NOT_ACTIVE" : "NOT_APPROVED", actionable);
    const scheduled = byVersion.find(plan => plan.status === "ACTIVE" && plan.approvedAt && plan.rules.length && plan.effectiveFrom > at);
    if (scheduled) return result("OUTSIDE_EFFECTIVE_PERIOD", scheduled);
    if (mostRecent.effectiveUntil && mostRecent.effectiveUntil <= at) return result("OUTSIDE_EFFECTIVE_PERIOD", mostRecent);
    if (["RETIRED", "REJECTED"].includes(mostRecent.status)) return result("MISSING");
    return result("AGREEMENT_INVALID", mostRecent);
  }
  // The global report, certificate preparation, storefront projection and
  // transaction admission must agree on the same actual financial rules.
  const scope = /^STORE:(.+)$/.exec(mostRecent.scopeKey);
  if (!scope) return result("AGREEMENT_INVALID", mostRecent);
  const currentlyApproved = effective.filter(plan =>
    plan.subjectType === "MARKETPLACE_STORE_ORDER" && plan.scopeKey === mostRecent.scopeKey &&
    isCurrentIndependentlyApprovedPlan(plan, at));
  if (!allowIsolatedSettlementFixture) {
    const coverage = evaluateMarketplaceStoreCommissionPlanCoverage({ now: at, activeStoreIds: [scope[1]!], plans: currentlyApproved });
    if (!coverage.ready) return result(coverage.reasonCode === "STORE_COMMISSION_SCOPE_AMBIGUOUS" ? "AMBIGUOUS" : "AGREEMENT_INVALID", mostRecent);
  }
  if (currentlyApproved.length !== 1) return result(currentlyApproved.length > 1 ? "AMBIGUOUS" : "AGREEMENT_INVALID", mostRecent);
  if (entitlement) {
    const matching = currentlyApproved.find(plan =>
      plan.publicReference === entitlement.planReference &&
      (entitlement.planVersion === null || plan.versionNumber === entitlement.planVersion));
    return matching ? result("READY", matching) : result("ENTITLEMENT_MISMATCH", currentlyApproved[0]);
  }
  return result("READY", currentlyApproved.sort((a, b) => b.versionNumber - a.versionNumber)[0]);
}

const commissionReadinessPlanSelect = { id: true, publicReference: true, versionNumber: true, status: true,
        subjectType: true, scopeKey: true, currency: true, basisType: true, calculationVersion: true, createdByUserId: true, ownerApproved: true, approvedByUserId: true,
        approvedAt: true, effectiveFrom: true, effectiveUntil: true, rules: { select: { id: true, ruleCode: true, allocationType: true, beneficiaryType: true, calculationMethod: true, rateBasisPoints: true, fixedAmount: true, minimumAmount: true, maximumAmount: true, priority: true } } } satisfies Prisma.CommissionPlanSelect;

function entitlementRestriction(grant: { benefitDefinition: { eligibilityConditions: unknown } } | null): EntitlementRestriction {
  const conditions = grant?.benefitDefinition.eligibilityConditions;
  const object = conditions && typeof conditions === "object" && !Array.isArray(conditions) ? conditions as Record<string, unknown> : null;
  return grant ? {
    planReference: typeof object?.approvedCommissionPlanReference === "string" ? object.approvedCommissionPlanReference : null,
    planVersion: typeof object?.approvedCommissionPlanVersion === "number" ? object.approvedCommissionPlanVersion : null,
  } : null;
}

/** Batch the exact checkout/cockpit classifier for the operator census. */
export async function getStoreCommissionReadinessBatch(
  storeIds: readonly string[],
  database: Pick<Prisma.TransactionClient, "commissionPlan" | "subscriptionEntitlementGrant">,
  at: Date,
) {
  const [plans, grants] = await Promise.all([
    database.commissionPlan.findMany({
      where: { subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: { in: storeIds.map(id => `STORE:${id}`) }, currency: "ZAR" },
      select: commissionReadinessPlanSelect, orderBy: { versionNumber: "desc" },
    }),
    database.subscriptionEntitlementGrant.findMany({
      where: { storeId: { in: [...storeIds] }, status: "ACTIVE", effectiveFrom: { lte: at }, effectiveUntil: { gt: at },
        billingCycle: { status: "PAID" }, contract: { status: { in: ["ACTIVE", "PAUSED", "CANCELLATION_SCHEDULED"] } },
        benefitDefinition: { benefitType: "APPROVED_COMMISSION_PLAN_ELIGIBILITY", permittedConsumingPhase: "CHECKOUT_REVIEW" } },
      select: { storeId: true, benefitDefinition: { select: { eligibilityConditions: true } } },
      orderBy: [{ effectiveUntil: "asc" }, { id: "asc" }],
    }),
  ]);
  const planByStore = new Map<string, PlanEvidence[]>();
  for (const plan of plans) {
    const id = plan.scopeKey.slice("STORE:".length);
    planByStore.set(id, [...(planByStore.get(id) ?? []), plan]);
  }
  const entitlementByStore = new Map<string, EntitlementRestriction>();
  for (const grant of grants) if (grant.storeId && !entitlementByStore.has(grant.storeId)) entitlementByStore.set(grant.storeId, entitlementRestriction(grant));
  return new Map(storeIds.map(id => [id, classifyStoreCommissionReadiness(planByStore.get(id) ?? [], entitlementByStore.get(id) ?? null, at,
    isDisposableBrowserValidationAllowed() && !isActualProductionInstance())]));
}

export async function getStoreCommissionReadiness(
  storeId: string,
  database: Pick<typeof prisma, "commissionPlan" | "subscriptionEntitlementGrant"> = prisma,
  at: Date = new Date(),
): Promise<StoreCommissionReadiness> {
  const [plans, entitlementGrant] = await Promise.all([
    database.commissionPlan.findMany({
      where: { subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: `STORE:${storeId}`, currency: "ZAR" },
      select: commissionReadinessPlanSelect,
      orderBy: { versionNumber: "desc" },
    }),
    database.subscriptionEntitlementGrant.findFirst({
      where: {
        storeId, status: "ACTIVE", effectiveFrom: { lte: at }, effectiveUntil: { gt: at },
        billingCycle: { status: "PAID" },
        contract: { status: { in: ["ACTIVE", "PAUSED", "CANCELLATION_SCHEDULED"] } },
        benefitDefinition: { benefitType: "APPROVED_COMMISSION_PLAN_ELIGIBILITY", permittedConsumingPhase: "CHECKOUT_REVIEW" },
      },
      select: { benefitDefinition: { select: { eligibilityConditions: true } } },
      orderBy: [{ effectiveUntil: "asc" }, { id: "asc" }],
    }),
  ]);
  const entitlement = entitlementRestriction(entitlementGrant);
  // The named disconnected browser DB deliberately exercises fixed and 50%
  // residual settlement fixtures. No live credentials or remote DB may use them.
  return classifyStoreCommissionReadiness(plans, entitlement, at,
    isDisposableBrowserValidationAllowed() && !isActualProductionInstance());
}
