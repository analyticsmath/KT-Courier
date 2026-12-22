import { prisma } from "@/lib/db/prisma";
import { isPromoterProgrammePlan } from "./revenue-funding-policy";
import { validateSupplementalRewards } from "./supplemental-reward-policy";

export type PublishedPromoterRewardTerms = { eligible: boolean; holdDays: number; direct: string[]; supplemental: string[] };

/** Internal plan identifiers and approval actors stay within this authority.
 * Promoter-facing callers receive only independently approved economic terms,
 * never the backing financial configuration, identifiers or internal evidence. */
export async function getPublishedPromoterRewardTerms(references: readonly string[]) {
  const rows = await prisma.promoterProgramVersion.findMany({
    where: { publicReference: { in: [...references] }, status: "ACTIVE", program: { status: "ACTIVE" }, startsAt: { lte: new Date() }, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] },
    select: { publicReference: true, startsAt: true, endsAt: true, qualificationHoldDays: true, qualifyingEventType: true,
      commissionPlanVersionId: true, teamRules: true, bonusRules: true, rankDefinitions: { select: { code: true, displayName: true } },
      program: { select: { code: true } } },
  });
  const plans = await prisma.commissionPlan.findMany({ where: { id: { in: [...new Set(rows.map(row => row.commissionPlanVersionId))] } }, include: { rules: { orderBy: { priority: "asc" } } } });
  return new Map(rows.map(row => {
    const plan = plans.find(plan => plan.id === row.commissionPlanVersionId);
    let eligible = isPromoterProgrammePlan(plan ?? null, row.program.code, row.startsAt, row.endsAt) && Boolean(plan?.rules.every(rule => rule.calculationMethod === "FIXED_AMOUNT" ? rule.fixedAmount != null : rule.rateBasisPoints != null));
    const direct = eligible && plan ? plan.rules.map(rule => {
      const rate = rule.calculationMethod === "FIXED_AMOUNT" ? "R" + rule.fixedAmount?.toFixed(2) : (Number(rule.rateBasisPoints) / 100).toFixed(2) + "% of " + (plan.basisType === "ORDER_SUBTOTAL" ? "order subtotal excluding VAT" : "order total");
      return rate + (rule.minimumAmount ? " · minimum R" + rule.minimumAmount.toFixed(2) : "") + (rule.maximumAmount ? " · maximum R" + rule.maximumAmount.toFixed(2) : "");
    }) : [];
    const supplemental: string[] = [];
    try {
      const config = validateSupplementalRewards(row, row.rankDefinitions, row.qualifyingEventType);
      const rankName = (code: string) => row.rankDefinitions.find(rank => rank.code === code)?.displayName ?? code;
      const rate = (rule: { amount: number; amountType: string }) => rule.amountType === "FIXED" ? "R" + rule.amount.toFixed(2) : rule.amount.toFixed(2) + "% of settled platform commission";
      for (const rule of config.teamRules?.rewards ?? []) supplemental.push("Team level " + rule.depth + " · " + rankName(rule.requiredRankCode) + " or higher · " + rate(rule) + " · " + (rule.activityScope === "RECURRING" ? "repeat sales only" : rule.activityScope === "BOTH" ? "first and repeat sales" : "first sale only") + (rule.activityWindowDays ? " · " + rule.activityWindowDays + " days for repeat sales" : ""));
      for (const rule of config.bonusRules?.rewards ?? []) {
        const type = rule.trigger === "MONTHLY_QUALIFICATION" ? "Monthly bonus" : rule.trigger === "QUALIFIED_TRANSACTION" ? "Qualified sale bonus" : rule.trigger === "DELIVERY_COMMISSION" ? "Recurring delivery commission" : "Recurring customer spending commission";
        supplemental.push(type + " · " + rankName(rule.requiredRankCode) + " or higher · " + rate(rule) + ("activityWindowDays" in rule ? " · " + rule.activityWindowDays + " days after first qualification" : "") + (rule.trigger === "MONTHLY_QUALIFICATION" ? (rule.fundingScope === "DIRECT_AND_TEAM" ? " · own and historical team acquisitions up to level " + rule.maximumTeamDepth : " · own acquisitions") : ""));
      }
    } catch { eligible = false; }
    return [row.publicReference, { eligible, holdDays: row.qualificationHoldDays, direct, supplemental }] as const;
  }));
}
