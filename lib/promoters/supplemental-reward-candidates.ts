import { createHash } from "node:crypto";
import type { ActivityProof } from "./recurring-commission.service";
import type { Prisma } from "@prisma/client";
import { supplementalRewardKey, validateSupplementalRewards, type SupplementalRewardRule } from "./supplemental-reward-policy";

export type SupplementalCandidate = {
  key: string;
  accountId: string;
  kind: "TEAM" | "TRANSACTION_BONUS" | "MONTHLY_BONUS" | "DELIVERY_COMMISSION" | "CUSTOMER_SPENDING_COMMISSION";
  activity?: ActivityProof;
  rule: SupplementalRewardRule;
  periodKey: string;
  evaluationId: string;
  edgeIds: string[];
};

/** Resolve effective ancestry and completed month evidence, never the current
 * referral tree or a rank supplied by the caller. */
export async function resolveSupplementalCandidates(tx: Prisma.TransactionClient, q: {
  id: string; programVersionId: string; qualifiedAt: Date | null; status: string;
  attribution: { promoterAccountId: string };
}, now = new Date()): Promise<SupplementalCandidate[]> {
  const candidates: SupplementalCandidate[] = [];
  if (!q.qualifiedAt || q.status !== "RELEASED") return candidates;
  const periodKey = q.qualifiedAt.toISOString().slice(0, 7);
  if (periodKey >= now.toISOString().slice(0, 7)) return candidates;
  const version = await tx.promoterProgramVersion.findUnique({
    where: { id: q.programVersionId }, include: { rankDefinitions: true },
  });
  if (!version?.approvedAt || !version.approvedByUserId || version.approvedByUserId === version.draftedByUserId ||
      !version.activatedAt || q.qualifiedAt < version.startsAt || (version.endsAt && q.qualifiedAt >= version.endsAt)) return candidates;
  const config = validateSupplementalRewards(version, version.rankDefinitions);
  const directAccount = q.attribution.promoterAccountId;
  const add = async (accountId: string, rules: readonly SupplementalRewardRule[], kind: SupplementalCandidate["kind"], edgeIds: string[]) => {
    const enrollment = await tx.promoterEnrollment.findUnique({ where: { promoterAccountId_programVersionId: { promoterAccountId: accountId, programVersionId: version.id } } });
    if (!enrollment || enrollment.status !== "ACTIVE" || enrollment.enrolledAt > q.qualifiedAt!) return;
    const evaluation = await tx.promoterQualificationEvaluation.findUnique({ where: { promoterAccountId_programVersionId_periodKey: { promoterAccountId: accountId, programVersionId: version.id, periodKey } }, include: { rankDefinition: true } });
    if (!evaluation?.qualified || evaluation.status !== "COMPLETED" || !evaluation.rankDefinition || evaluation.rankDefinition.programVersionId !== version.id) return;
    const rule = [...rules].sort((a, b) => (version.rankDefinitions.find(rank => rank.code === b.requiredRankCode)?.rankOrder ?? -1) - (version.rankDefinitions.find(rank => rank.code === a.requiredRankCode)?.rankOrder ?? -1)).find(item => {
      const required = version.rankDefinitions.find(rank => rank.code === item.requiredRankCode);
      return required && evaluation.rankDefinition!.rankOrder >= required.rankOrder;
    });
    if (!rule) return;
    const key = createHash("sha256").update(supplementalRewardKey(version.id, accountId, rule.code, q.id, kind === "MONTHLY_BONUS" ? periodKey : undefined)).digest("hex");
    candidates.push({ key, accountId, kind, rule, periodKey, evaluationId: evaluation.id, edgeIds: [...edgeIds] });
  };
  const teamRules = [...(config.teamRules?.rewards ?? [])].sort((a, b) => a.depth - b.depth);
  const seen = new Set([directAccount]);
  const edges: string[] = [];
  let child = directAccount;
  for (let depth = 1; depth <= (teamRules.at(-1)?.depth ?? 0); depth++) {
    const matches = await tx.promoterTeamEdge.findMany({ where: { programVersionId: version.id, childPromoterAccountId: child, effectiveFrom: { lte: q.qualifiedAt }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: q.qualifiedAt } }] }, take: 2 });
    if (matches.length !== 1 || seen.has(matches[0].parentPromoterAccountId)) break;
    const edge = matches[0];
    child = edge.parentPromoterAccountId;
    seen.add(child);
    edges.push(edge.id);
    const rules = teamRules.filter(row => row.depth === depth);
    if (rules.length) await add(child, rules, "TEAM", edges);
  }
  for (const rule of config.bonusRules?.rewards ?? []) {
    if (rule.trigger === "MONTHLY_QUALIFICATION" || rule.trigger === "QUALIFIED_TRANSACTION") await add(directAccount, [rule], rule.trigger === "MONTHLY_QUALIFICATION" ? "MONTHLY_BONUS" : "TRANSACTION_BONUS", []);
  }
  return candidates;
}
