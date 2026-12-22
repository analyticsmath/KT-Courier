import { z } from "zod";
import { PromoterError } from "./errors";

const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
const amount = z.number().finite().positive().max(1_000_000).refine(v => Math.abs(v * 100 - Math.round(v * 100)) < 0.00001);
const fields = { code, requiredRankCode: code, amountType: z.enum(["FIXED", "PERCENTAGE"]), amount };
const team = z.object({ ...fields, depth: z.number().int().min(1).max(12) }).strict();
const bonus = z.object({ ...fields, trigger: z.enum(["QUALIFIED_TRANSACTION", "MONTHLY_QUALIFICATION"]) }).strict();
export const supplementalRewardFields = {
  teamRules: z.object({ rewards: z.array(team).max(12) }).strict().nullable().optional(),
  bonusRules: z.object({ rewards: z.array(bonus).max(20) }).strict().nullable().optional(),
};
const schema = z.object(supplementalRewardFields);
export type SupplementalRewardConfiguration = z.infer<typeof schema>;
export type SupplementalRewardRule = z.infer<typeof team> | z.infer<typeof bonus>;

export function validateSupplementalRewards(input: unknown, ranks: readonly { code: string }[]): SupplementalRewardConfiguration {
  const parsed = schema.safeParse(input);
  const invalid = () => new PromoterError("PROMOTER_INVALID_COMMAND", "Use distinct reward codes, one team rate per level, existing ranks, and positive amounts (percentage at most 100%; monthly bonuses fixed).");
  if (!parsed.success) throw invalid();
  const teams = parsed.data.teamRules?.rewards ?? [];
  const bonuses = parsed.data.bonusRules?.rewards ?? [];
  const rules = [...teams, ...bonuses];
  if (new Set(rules.map(rule => rule.code)).size !== rules.length ||
      new Set(teams.map(rule => rule.depth)).size !== teams.length ||
      rules.some(rule => !ranks.some(rank => rank.code === rule.requiredRankCode) || (rule.amountType === "PERCENTAGE" && rule.amount > 100)) ||
      bonuses.some(rule => rule.trigger === "MONTHLY_QUALIFICATION" && rule.amountType !== "FIXED")) throw invalid();
  return parsed.data;
}

export function supplementalRewardKey(versionId: string, accountId: string, ruleCode: string, sourceId: string, periodKey?: string) {
  return JSON.stringify([versionId, accountId, ruleCode, periodKey ? "MONTH" : "SALE", periodKey ?? sourceId]);
}
