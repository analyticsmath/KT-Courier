import { z } from "zod";
import { PromoterError } from "./errors";

const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
const amount = z.number().finite().positive().max(1_000_000).refine(v => Math.abs(v * 100 - Math.round(v * 100)) < 0.00001);
const fields = { code, requiredRankCode: code, amountType: z.enum(["FIXED", "PERCENTAGE"]), amount };
const team = z.object({ ...fields, depth: z.number().int().min(1).max(12), activityScope: z.enum(["ACQUISITION", "RECURRING", "BOTH"]).optional(), activityWindowDays: z.number().int().min(1).max(3650).optional() }).strict();
const bonus = z.discriminatedUnion("trigger", [
  z.object({ ...fields, trigger: z.literal("QUALIFIED_TRANSACTION") }).strict(),
  z.object({ ...fields, trigger: z.literal("MONTHLY_QUALIFICATION"), fundingScope: z.enum(["DIRECT", "DIRECT_AND_TEAM"]).optional(), maximumTeamDepth: z.number().int().min(1).max(12).optional() }).strict(),
  z.object({ ...fields, trigger: z.literal("DELIVERY_COMMISSION"), activityWindowDays: z.number().int().min(1).max(3650) }).strict(),
  z.object({ ...fields, trigger: z.literal("CUSTOMER_SPENDING_COMMISSION"), activityWindowDays: z.number().int().min(1).max(3650) }).strict(),
]);
export const supplementalRewardFields = {
  teamRules: z.object({ rewards: z.array(team).max(60) }).strict().nullable().optional(),
  bonusRules: z.object({ rewards: z.array(bonus).max(20) }).strict().nullable().optional(),
};
const schema = z.object(supplementalRewardFields);
export type SupplementalRewardConfiguration = z.infer<typeof schema>;
export type SupplementalRewardRule = z.infer<typeof team> | z.infer<typeof bonus>;

export function validateSupplementalRewards(input: unknown, ranks: readonly { code: string }[], eventType?: string): SupplementalRewardConfiguration {
  const parsed = schema.safeParse(input);
  const invalid = () => new PromoterError("PROMOTER_INVALID_COMMAND", "Use distinct reward codes, one rate per team level and rank or recurring commission type and rank, existing ranks, and positive amounts (percentage at most 100%; monthly bonuses fixed).");
  if (!parsed.success) throw invalid();
  const teams = parsed.data.teamRules?.rewards ?? [];
  const bonuses = parsed.data.bonusRules?.rewards ?? [];
  const rules = [...teams, ...bonuses];
  if (new Set(rules.map(rule => rule.code)).size !== rules.length ||
      new Set(teams.map(rule => rule.depth + ":" + rule.requiredRankCode)).size !== teams.length ||
      new Set(bonuses.filter(rule => "activityWindowDays" in rule).map(rule => rule.trigger + ":" + rule.requiredRankCode)).size !== bonuses.filter(rule => "activityWindowDays" in rule).length ||
      rules.some(rule => !ranks.some(rank => rank.code === rule.requiredRankCode) || (rule.amountType === "PERCENTAGE" && rule.amount > 100)) ||
      bonuses.some(rule => rule.trigger === "MONTHLY_QUALIFICATION" && rule.amountType !== "FIXED")) throw invalid();
  if (teams.some(rule => (rule.activityScope === "RECURRING" || rule.activityScope === "BOTH") !== (rule.activityWindowDays !== undefined)) ||
    bonuses.some(rule => rule.trigger === "MONTHLY_QUALIFICATION" && (rule.fundingScope === "DIRECT_AND_TEAM") !== (rule.maximumTeamDepth !== undefined))) {
    throw new PromoterError("PROMOTER_INVALID_COMMAND", "Repeat team rewards require a positive earning window. Team-funded monthly bonuses require a defined maximum ancestor depth.");
  }
  if (eventType && bonuses.some(rule => rule.trigger === "DELIVERY_COMMISSION" && eventType !== "DRIVER_FIRST_COMPLETED_SETTLED_DELIVERY" ||
      rule.trigger === "CUSTOMER_SPENDING_COMMISSION" && !["CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", "CUSTOMER_FIRST_COMPLETED_SETTLED_MARKETPLACE_ORDER", "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER"].includes(eventType))) {
    throw new PromoterError("PROMOTER_INVALID_COMMAND", "Choose recurring delivery commission only for driver acquisition, and customer spending commission only for customer or business acquisition.");
  }
  return parsed.data;
}

export function supplementalRewardKey(versionId: string, accountId: string, ruleCode: string, sourceId: string, periodKey?: string) {
  return JSON.stringify([versionId, accountId, ruleCode, periodKey ? "MONTH" : "SALE", periodKey ?? sourceId]);
}

export function isRecurringTeamRule(rule: { activityScope?: string }) {
  return rule.activityScope === "RECURRING" || rule.activityScope === "BOTH";
}
export function teamMonthlyDepth(rule: SupplementalRewardRule): number {
  return "trigger" in rule && rule.trigger === "MONTHLY_QUALIFICATION" && rule.fundingScope === "DIRECT_AND_TEAM" ? rule.maximumTeamDepth ?? 0 : 0;
}
