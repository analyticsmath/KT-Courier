import { Prisma } from "@prisma/client";

export type RevenueCapacity = Readonly<{ id: string; amount: Prisma.Decimal; alreadyFunded: Prisma.Decimal }>;
/** Reward calculations are never silently reduced. The full approved amount must
 * be covered by actual, as-yet-unused platform commission from the qualifying sale. */
export function allocatePromoterRevenue(amount: Prisma.Decimal, sources: readonly RevenueCapacity[]) {
  if (!amount.isFinite() || amount.lte(0) || amount.decimalPlaces() > 2 || new Set(sources.map(row => row.id)).size !== sources.length) return null;
  let remaining = amount;
  const allocations: { sourceAllocationId: string; amount: Prisma.Decimal }[] = [];
  if (sources.some(source => !source.amount.isFinite() || !source.alreadyFunded.isFinite() || source.amount.decimalPlaces() > 2 || source.alreadyFunded.decimalPlaces() > 2 || source.amount.lt(0) || source.alreadyFunded.lt(0) || source.alreadyFunded.gt(source.amount))) return null;
  for (const source of [...sources].sort((a, b) => a.id.localeCompare(b.id))) {
    const available = Prisma.Decimal.max(0, source.amount.sub(source.alreadyFunded));
    const allocated = Prisma.Decimal.min(available, remaining);
    if (allocated.gt(0)) allocations.push({ sourceAllocationId: source.id, amount: allocated });
    remaining = remaining.sub(allocated);
    if (remaining.isZero()) return allocations;
  }
  return null;
}

/** A programme can only promise rewards covered by its own approved plan for
 * the entire published effective period. Other stores/courier plans are not it. */
export function isPromoterProgrammePlan(plan: {
  scopeKey: string; status: string; approvedByUserId: string | null; createdByUserId: string;
  effectiveFrom: Date; effectiveUntil: Date | null; rules: readonly { beneficiaryType: string; allocationType: string }[];
} | null, programmeCode: string, startsAt: Date, endsAt: Date | null) {
  return Boolean(plan && plan.scopeKey === "PROMOTER:" + programmeCode.toUpperCase() && plan.status === "ACTIVE" && plan.approvedByUserId && plan.approvedByUserId !== plan.createdByUserId && plan.effectiveFrom <= startsAt && (!plan.effectiveUntil || (endsAt && plan.effectiveUntil >= endsAt)) && plan.rules.length && plan.rules.every(rule => rule.beneficiaryType === "PROMOTER" && rule.allocationType === "BENEFICIARY_COMMISSION_PAYABLE"));
}


/** Only an administrator's recorded verification and current signed agreement
 * qualify; historical self-reported statuses are not monetary authorization. */
export function hasReviewedPromoterCompliance(evidence: unknown): boolean {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const row = evidence as Record<string, unknown>;
  return typeof row.evidenceReference === "string" && /^[A-Za-z0-9._:-]{6,160}$/.test(row.evidenceReference) &&
    typeof row.reviewedByUserId === "string" && row.reviewedByUserId.length > 0 &&
    typeof row.reviewedAt === "string" && Number.isFinite(Date.parse(row.reviewedAt));
}
export async function hasCurrentPromoterAgreement(tx: Prisma.TransactionClient, promoterAccountId: string) {
  const now = new Date();
  return Boolean(await tx.promoterAgreementAcceptance.findFirst({ where: { promoterAccountId, agreementVersion: { status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] } }, select: { id: true } }));
}
