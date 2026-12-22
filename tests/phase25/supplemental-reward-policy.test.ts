import { describe, it, expect, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { validateSupplementalRewards, supplementalRewardKey } from "@/lib/promoters/supplemental-reward-policy";
import { resolveSupplementalCandidates } from "@/lib/promoters/supplemental-reward-candidates";

const ranks = [{ id: "starter", code: "STARTER", rankOrder: 1, programVersionId: "v" }, { id: "leader", code: "LEADER", rankOrder: 2, programVersionId: "v" }];
const team = { code: "LEVEL_ONE", requiredRankCode: "LEADER", amountType: "PERCENTAGE", amount: 5, depth: 1 };
const bonus = { code: "MONTH_END", requiredRankCode: "STARTER", amountType: "FIXED", amount: 30, trigger: "MONTHLY_QUALIFICATION" };
const config = { teamRules: { rewards: [team] }, bonusRules: { rewards: [bonus] } };
describe("KT50 approved supplemental terms", () => {
  it("requires only actual configured rules; missing rules are disabled", () => {
    expect(validateSupplementalRewards({}, ranks)).toEqual({});
    expect(validateSupplementalRewards(config, ranks)).toEqual(config);
    for (const invalid of [
      { teamRules: { rewards: [{ ...team, amount: 101 }] } },
      { teamRules: { rewards: [{ ...team, requiredRankCode: "UNKNOWN" }] } },
      { teamRules: { rewards: [team, { ...team, code: "OTHER" }] } },
      { bonusRules: { rewards: [{ ...bonus, amountType: "PERCENTAGE" }] } },
      { bonusRules: { rewards: [{ ...bonus, amount: 0 }] } },
      { bonusRules: { rewards: [{ ...bonus, amount: 1.001 }] } },
      { teamRules: { rewards: [{ ...team, activityScope: "RECURRING" }] } },
      { bonusRules: { rewards: [{ ...bonus, fundingScope: "DIRECT_AND_TEAM" }] } },
    ]) expect(() => validateSupplementalRewards(invalid, ranks)).toThrow();
  });
  it("keys monthly awards once per recipient, version, rule and period, but sale awards per source", () => {
    expect(supplementalRewardKey("v", "a", "R", "sale1", "2026-11")).toEqual(supplementalRewardKey("v", "a", "R", "sale2", "2026-11"));
    expect(supplementalRewardKey("v", "a", "R", "sale1")).not.toEqual(supplementalRewardKey("v", "a", "R", "sale2"));
    expect(supplementalRewardKey("v", "a", "R", "sale1", "2026-11")).not.toEqual(supplementalRewardKey("v", "b", "R", "sale1", "2026-11"));
  });
});
describe("KT50 historical team and period eligibility", () => {
  const sale = { id: "q", programVersionId: "v", qualifiedAt: new Date("2026-11-14"), status: "RELEASED", attribution: { promoterAccountId: "child" } };
  const asOf = new Date("2026-12-04");
  function db() {
    return {
      promoterProgramVersion: { findUnique: vi.fn().mockResolvedValue({ id: "v", ...config, approvedAt: new Date("2026-10-01"), approvedByUserId: "approver", draftedByUserId: "author", activatedAt: new Date("2026-10-02"), startsAt: new Date("2026-10-02"), rankDefinitions: ranks }) },
      promoterEnrollment: { findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE", enrolledAt: new Date("2026-10-02") }) },
      promoterQualificationEvaluation: { findUnique: vi.fn().mockImplementation(({ where }) => ({ id: "evaluation-" + where.promoterAccountId_programVersionId_periodKey.promoterAccountId, status: "COMPLETED", qualified: true, rankDefinition: ranks[1] })) },
      promoterTeamEdge: { findMany: vi.fn().mockResolvedValue([{ id: "edge", parentPromoterAccountId: "parent" }]) },
    };
  }
  it("selects a proven eligible ancestor and one direct monthly bonus, never a mutable current relationship", async () => {
    const tx = db();
    const result = await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, sale, asOf);
    expect(result.map(row => [row.kind, row.accountId, row.edgeIds])).toEqual([["TEAM", "parent", ["edge"]], ["MONTHLY_BONUS", "child", []]]);
    expect(tx.promoterTeamEdge.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ effectiveFrom: { lte: sale.qualifiedAt }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: sale.qualifiedAt } }] }) }));
    expect(tx.promoterQualificationEvaluation.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ promoterAccountId_programVersionId_periodKey: expect.objectContaining({ periodKey: "2026-11" }) }) }));
  });
  it("uses historical team acquisitions to identify the same monthly reward as own acquisitions", async () => {
    const tx = db();
    const stored = await tx.promoterProgramVersion.findUnique();
    tx.promoterProgramVersion.findUnique.mockResolvedValue({ ...stored, teamRules: { rewards: [{ ...team, activityScope: "RECURRING", activityWindowDays: 120 }] }, bonusRules: { rewards: [{ ...bonus, fundingScope: "DIRECT_AND_TEAM", maximumTeamDepth: 1 }] } });
    const fromChild = await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, sale, asOf);
    expect(fromChild.map(row => [row.kind, row.accountId])).toEqual([["MONTHLY_BONUS", "parent"], ["MONTHLY_BONUS", "child"]]);
    tx.promoterTeamEdge.findMany.mockResolvedValue([]);
    const own = await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, { ...sale, id: "own", attribution: { promoterAccountId: "parent" } }, asOf);
    expect(own[0].key).toEqual(fromChild[0].key);
  });
  it("uses only the highest eligible team commission tier at a level", async () => {
    const tx = db();
    const stored = await tx.promoterProgramVersion.findUnique();
    tx.promoterProgramVersion.findUnique.mockResolvedValue({ ...stored, teamRules: { rewards: [{ ...team, code: "BASE_RATE", requiredRankCode: "STARTER", amount: 2 }, team] } });
    const result = await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, sale, asOf);
    expect(result.filter(row => row.kind === "TEAM").map(row => row.rule.code)).toEqual(["LEVEL_ONE"]);
  });
  it("excludes cycles, ambiguous ancestry, below-rank or unqualified promoters, and incomplete periods", async () => {
    const tx = db();
    tx.promoterTeamEdge.findMany.mockResolvedValue([{ id: "self", parentPromoterAccountId: "child" }]);
    expect((await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, sale, asOf)).map(row => row.kind)).toEqual(["MONTHLY_BONUS"]);
    tx.promoterTeamEdge.findMany.mockResolvedValue([{ id: "edge", parentPromoterAccountId: "parent" }]);
    tx.promoterQualificationEvaluation.findUnique.mockResolvedValue({ id: "evaluation", qualified: true, status: "COMPLETED", rankDefinition: ranks[0] });
    expect((await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, sale, asOf)).map(row => row.kind)).toEqual(["MONTHLY_BONUS"]);
    expect(await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, sale, new Date("2026-11-20"))).toEqual([]);
    expect(await resolveSupplementalCandidates(tx as unknown as Prisma.TransactionClient, { ...sale, status: "REVERSED" }, asOf)).toEqual([]);
  });
});
