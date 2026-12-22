import { z } from "zod";
import { PromoterError } from "./errors";
import { validateSupplementalRewards } from "./supplemental-reward-policy";

export const qualificationRuleTypes = [
  "DIRECT_REFERRAL_COUNT", "QUALIFIED_TARGET_COUNT", "MONTHLY_ACTIVITY_COUNT",
  "TEAM_MEMBER_COUNT", "TEAM_QUALIFIED_COUNT", "QUALIFYING_TRANSACTION_COUNT",
  "QUALIFYING_REVENUE_AMOUNT",
] as const;
export const qualificationRuleLabels: Record<(typeof qualificationRuleTypes)[number], string> = {
  DIRECT_REFERRAL_COUNT: "Direct referred accounts",
  QUALIFIED_TARGET_COUNT: "Qualified referred accounts",
  MONTHLY_ACTIVITY_COUNT: "Valid referral activity",
  TEAM_MEMBER_COUNT: "Team members",
  TEAM_QUALIFIED_COUNT: "Team qualified transactions",
  QUALIFYING_TRANSACTION_COUNT: "Qualified transactions",
  QUALIFYING_REVENUE_AMOUNT: "Qualifying revenue (R)",
};
const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
export const qualificationRuleSchema = z.object({
  code, type: z.enum(qualificationRuleTypes),
  configuration: z.object({
    minimum: z.number().finite().nonnegative().max(1_000_000_000),
    requiredDescendantRankCode: code.optional(),
    maxTeamDepth: z.number().int().min(1).max(12).optional(),
  }).strict(),
  required: z.boolean().optional(),
}).strict();
export const rankDefinitionSchema = z.object({
  code, displayName: z.string().trim().min(2).max(120), rankOrder: z.number().int().min(0).max(999),
  qualificationRuleCodes: z.array(code).max(100),
  benefitConfiguration: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();
export const rankConfigurationFields = {
  rankDefinitions: z.array(rankDefinitionSchema).min(1).max(20),
  qualificationRules: z.array(qualificationRuleSchema).min(1).max(100),
};
const schema = z.object(rankConfigurationFields);
export type RankConfiguration = z.infer<typeof schema>;

/** The same constraints apply to a first draft, later versions and review. */
export function validateRankConfiguration(input: unknown): RankConfiguration {
  const result = schema.safeParse(input);
  if (!result.success) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Define at least one rank and qualification rule, with valid codes and non-negative thresholds.");
  const { rankDefinitions, qualificationRules } = result.data;
  const unique = (values: readonly (string | number)[]) => new Set(values).size === values.length;
  if (!unique(rankDefinitions.map(rank => rank.code)) || !unique(rankDefinitions.map(rank => rank.rankOrder)) || !unique(qualificationRules.map(rule => rule.code))) {
    throw new PromoterError("PROMOTER_INVALID_COMMAND", "Rank codes, rank order and rule codes must be unique within the programme version.");
  }
  const rules = new Set(qualificationRules.map(rule => rule.code));
  for (const rule of qualificationRules) {
    const { requiredDescendantRankCode, maxTeamDepth } = rule.configuration;
    if ((requiredDescendantRankCode || maxTeamDepth !== undefined) &&
        (rule.type !== "TEAM_QUALIFIED_COUNT" || !requiredDescendantRankCode || maxTeamDepth === undefined ||
         !rankDefinitions.some(rank => rank.code === requiredDescendantRankCode))) {
      throw new PromoterError("PROMOTER_INVALID_COMMAND", "A named team rank requires an existing rank code and team depth from 1 to 12.");
    }
    const amount = rule.configuration.minimum;
    if (rule.type === "QUALIFYING_REVENUE_AMOUNT" ? Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001 : !Number.isInteger(amount)) {
      throw new PromoterError("PROMOTER_INVALID_COMMAND", "Count thresholds must be integers and revenue thresholds must use at most two decimal places.");
    }
  }
  const ordered = [...rankDefinitions].sort((a, b) => a.rankOrder - b.rankOrder);
  for (const [index, rank] of ordered.entries()) {
    for (const rule of qualificationRules.filter(rule => rank.qualificationRuleCodes.includes(rule.code))) {
      const target = rankDefinitions.find(item => item.code === rule.configuration.requiredDescendantRankCode);
      if (target && target.rankOrder >= rank.rankOrder) {
        throw new PromoterError("PROMOTER_INVALID_COMMAND", "A rank must require a strictly lower descendant rank to avoid circular qualification.");
      }
    }
    if (!unique(rank.qualificationRuleCodes) || rank.qualificationRuleCodes.some(item => !rules.has(item)) || (index > 0 && rank.qualificationRuleCodes.length === 0)) {
      throw new PromoterError("PROMOTER_INVALID_COMMAND", "Ranks must reference distinct existing rules; only the first rank may have no requirements.");
    }
  }
  return result.data;
}

/** Prisma rows also contain internal metadata; only the editable fields are validated. */
export function validateStoredRankConfiguration(version: { rankDefinitions?: unknown; qualificationRules?: unknown; teamRules?: unknown; bonusRules?: unknown; qualifyingEventType?: string }) {
  const select = (rows: unknown, keys: string[]) => Array.isArray(rows) ? rows.map(row => Object.fromEntries(keys.filter(key => row[key] !== undefined).map(key => [key, row[key]]))) : rows;
  const configuration = validateRankConfiguration({
    rankDefinitions: select(version.rankDefinitions, ["code", "displayName", "rankOrder", "qualificationRuleCodes", "benefitConfiguration"]),
    qualificationRules: select(version.qualificationRules, ["code", "type", "configuration", "required"]),
  });
  validateSupplementalRewards(version, configuration.rankDefinitions, version.qualifyingEventType);
  return configuration;
}

export function assertProgrammeDates(startsAt: unknown, endsAt: unknown) {
  if (!(startsAt instanceof Date) || !Number.isFinite(startsAt.getTime()) ||
      (endsAt != null && (!(endsAt instanceof Date) || !Number.isFinite(endsAt.getTime()) || endsAt <= startsAt))) {
    throw new PromoterError("PROMOTER_INVALID_COMMAND", "Programme effective dates must be valid and the end must be after the start.");
  }
}
