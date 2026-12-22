import { expect, it, vi } from "vitest";
vi.mock("@/lib/promoters/production-readiness", () => ({
  resolvePromotersGovernedReady: vi.fn().mockResolvedValue(true),
  assertPromotersProductionReady: vi.fn(),
}));
import { validateRankConfiguration, validateStoredRankConfiguration } from "@/lib/promoters/rank-configuration";
import { PromoterLifecycleService } from "@/lib/promoters/lifecycle.service";
import { evaluatePromoterRules, projectRankProgress, readNamedDescendantRankRequirements, readPromoterPeriodMetrics, type PromoterPeriodMetrics } from "@/lib/promoters/team-qualification.service";
import type { Prisma } from "@prisma/client";

const config = {
  rankDefinitions: [
    { code: "STARTER", displayName: "Starter", rankOrder: 0, qualificationRuleCodes: [] },
    { code: "NEXT", displayName: "Next rank", rankOrder: 1, qualificationRuleCodes: ["DIRECT", "REVENUE"] },
  ],
  qualificationRules: [
    { code: "DIRECT", type: "DIRECT_REFERRAL_COUNT" as const, configuration: { minimum: 3 }, required: true },
    { code: "REVENUE", type: "QUALIFYING_REVENUE_AMOUNT" as const, configuration: { minimum: 10.25 }, required: false },
  ],
};

it("rejects missing and broken or ambiguous commercial rank criteria", () => {
  expect(() => validateRankConfiguration({})).toThrow("Define at least one rank");
  expect(() => validateRankConfiguration({ ...config, rankDefinitions: [config.rankDefinitions[0], { ...config.rankDefinitions[1], rankOrder: 0 }] })).toThrow("unique");
  expect(() => validateRankConfiguration({ ...config, rankDefinitions: [config.rankDefinitions[0], { ...config.rankDefinitions[1], qualificationRuleCodes: ["MISSING"] }] })).toThrow("existing rules");
  expect(() => validateRankConfiguration({ ...config, qualificationRules: [{ ...config.qualificationRules[0], configuration: { minimum: 1.25 } }, config.qualificationRules[1]] })).toThrow("integers");
  expect(() => validateRankConfiguration({ ...config, qualificationRules: [config.qualificationRules[0], { ...config.qualificationRules[1], configuration: { minimum: 1.257 } }] })).toThrow("two decimal");
  expect(() => validateRankConfiguration({ ...config, rankDefinitions: [config.rankDefinitions[0], { ...config.rankDefinitions[1], qualificationRuleCodes: [] }] })).toThrow("first rank");
  expect(validateStoredRankConfiguration({ rankDefinitions: config.rankDefinitions.map(rank => ({ ...rank, id: rank.code })), qualificationRules: config.qualificationRules })).toEqual(config);
});

it("creates first-version rules and rank rows in the same transaction as the draft", async () => {
  const tx = {
    promoterEventIntent: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    promoterProgram: { create: vi.fn().mockResolvedValue({ id: "program-id", publicReference: "PPG-REFERENCE" }) },
    promoterProgramVersion: { create: vi.fn().mockResolvedValue({ id: "version-id" }) },
    promoterRankDefinition: { createMany: vi.fn() },
    promoterQualificationRule: { createMany: vi.fn() },
  };
  const db = { $transaction: (fn: (transaction: typeof tx) => unknown) => fn(tx) };
  const input = { operationId: "operation-draft-1", actorUserId: "admin", code: "PROGRAM", name: "Programme", targetType: "CUSTOMER", versionTerms: { startsAt: new Date("2026-10-01"), qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER" }, ...config };
  await new PromoterLifecycleService(db).createPromoterProgramDraft(input);
  expect(tx.promoterQualificationRule.createMany).toHaveBeenCalledWith({ data: config.qualificationRules.map(rule => expect.objectContaining({ ...rule, programVersionId: "version-id" })) });
  expect(tx.promoterRankDefinition.createMany).toHaveBeenCalledWith({ data: config.rankDefinitions.map(rank => expect.objectContaining({ ...rank, programVersionId: "version-id" })) });
  const intent = tx.promoterEventIntent.create.mock.calls[0][0].data;
  tx.promoterEventIntent.findUnique.mockResolvedValue(intent);
  await expect(new PromoterLifecycleService(db).createPromoterProgramDraft({ ...input, name: "Different terms" })).rejects.toThrow("different terms");
  expect(tx.promoterProgram.create).toHaveBeenCalledTimes(1);
});

it("prevents submitting an incomplete legacy draft", async () => {
  const tx = {
    promoterProgram: { findUnique: vi.fn().mockResolvedValue({ id: "p", targetType: "CUSTOMER", status: "DRAFT" }), update: vi.fn() },
    promoterProgramVersion: { findUnique: vi.fn().mockResolvedValue({ id: "v", programId: "p", status: "DRAFT", startsAt: new Date("2026-10-01"), qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", rankDefinitions: [], qualificationRules: [] }), update: vi.fn() },
  };
  const db = { $transaction: (fn: (transaction: typeof tx) => unknown) => fn(tx) };
  const input = { operationId: "operation-submit", actorUserId: "admin", programId: "p", programVersionId: "v" };
  await expect(new PromoterLifecycleService(db).submitPromoterProgram(input)).rejects.toThrow("Define at least one rank");
  expect(tx.promoterProgramVersion.update).not.toHaveBeenCalled();
  tx.promoterProgramVersion.findUnique.mockResolvedValue({ id: "v", programId: "p", status: "DRAFT", startsAt: new Date("2026-10-01"), qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", ...config });
  await new PromoterLifecycleService(db).submitPromoterProgram(input);
  expect(tx.promoterProgram.update).toHaveBeenCalledWith({ where: { id: "p" }, data: { status: "UNDER_REVIEW" } });
});

it("calculates live rank requirements without changing the frozen rank", () => {
  const metrics: PromoterPeriodMetrics = { DIRECT_REFERRAL_COUNT: 2, QUALIFIED_TARGET_COUNT: 1, MONTHLY_ACTIVITY_COUNT: 2, TEAM_MEMBER_COUNT: 0, TEAM_QUALIFIED_COUNT: 0, QUALIFYING_TRANSACTION_COUNT: 1, QUALIFYING_REVENUE_AMOUNT: 10.01 };
  const results = evaluatePromoterRules(config.qualificationRules, metrics);
  expect(projectRankProgress(config.rankDefinitions, results, 0)).toMatchObject({ name: "Next rank", requirements: [{ code: "DIRECT", actual: 2, remaining: 1, passed: false }, { code: "REVENUE", remaining: 0.24, passed: false }] });
  expect(projectRankProgress(config.rankDefinitions, results, 1)).toBeNull();
  expect(projectRankProgress(config.rankDefinitions, results, null)).toMatchObject({ name: "Starter", requirements: [] });
});

it("scopes qualification metrics to the promoter and version, excludes invalid attributions, and counts qualification date", async () => {
  const tx = {
    promoterTeamEdge: { findMany: vi.fn().mockResolvedValueOnce([{ childPromoterAccountId: "child" }, { childPromoterAccountId: "child" }, { childPromoterAccountId: "root" }]).mockResolvedValue([]) },
    promoterAttribution: { count: vi.fn().mockResolvedValue(3) },
    promoterTouch: { count: vi.fn().mockResolvedValue(5) },
    promoterQualification: { aggregate: vi.fn().mockResolvedValue({ _count: { _all: 2 }, _sum: { qualifyingAmount: "42.10" } }), count: vi.fn().mockResolvedValue(1) },
  };
  const range = { start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-11-01T00:00:00Z") };
  const metrics = await readPromoterPeriodMetrics(tx as unknown as Prisma.TransactionClient, "version", "root", range);
  expect(metrics).toMatchObject({ DIRECT_REFERRAL_COUNT: 3, QUALIFIED_TARGET_COUNT: 2, TEAM_MEMBER_COUNT: 1, TEAM_QUALIFIED_COUNT: 1, QUALIFYING_REVENUE_AMOUNT: 42.1 });
  expect(tx.promoterAttribution.count).toHaveBeenCalledWith({ where: { promoterAccountId: "root", programVersionId: "version", attributedAt: { gte: range.start, lt: range.end }, status: { in: ["ATTRIBUTED", "PENDING_QUALIFICATION", "QUALIFIED"] } } });
  expect(tx.promoterQualification.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ programVersionId: "version", qualifiedAt: { gte: range.start, lt: range.end }, attribution: { promoterAccountId: "root", status: "QUALIFIED" } }) }));
  expect(tx.promoterQualification.count).toHaveBeenCalledWith({ where: expect.objectContaining({ attribution: { promoterAccountId: { in: ["child"] }, status: "QUALIFIED" } }) });
});

it("requires proven named descendant rank at the configured depth and prior-period cutoff", async () => {
  const rules = [{ code: "TEAM_MANAGER", type: "TEAM_QUALIFIED_COUNT" as const, required: true, configuration: { minimum: 1, requiredDescendantRankCode: "STARTER", maxTeamDepth: 1 } }];
  const configured = { rankDefinitions: [config.rankDefinitions[0], { ...config.rankDefinitions[1], qualificationRuleCodes: ["TEAM_MANAGER"] }], qualificationRules: rules };
  expect(validateRankConfiguration(configured).qualificationRules).toEqual(rules);
  expect(() => validateRankConfiguration({ ...configured, qualificationRules: [{ ...rules[0], configuration: { ...rules[0].configuration, requiredDescendantRankCode: "NEXT" } }] })).toThrow("strictly lower");
  const rows = vi.fn().mockResolvedValue([{ publicReference: "EVALUATION-1" }]);
  const edges = vi.fn().mockResolvedValue([{ childPromoterAccountId: "child" }, { childPromoterAccountId: "root" }]);
  const db = { promoterTeamEdge: { findMany: edges }, promoterQualificationEvaluation: { findMany: rows } } as unknown as Prisma.TransactionClient;
  const range = { start: new Date("2026-10-01"), end: new Date("2026-11-01") };
  const evidence = await readNamedDescendantRankRequirements(db, "version", "root", rules, range);
  expect(edges).toHaveBeenCalledTimes(1);
  expect(rows).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ promoterAccountId: { in: ["child"] }, qualified: true, periodKey: "2026-09", rankDefinition: { code: "STARTER" }, evaluatedAt: { lt: range.end } }) }));
  const metrics = { TEAM_QUALIFIED_COUNT: 50 } as PromoterPeriodMetrics;
  expect(evaluatePromoterRules(rules, metrics)).toMatchObject([{ actual: 0, passed: false }]);
  expect(evaluatePromoterRules(rules, metrics, evidence)).toMatchObject([{ actual: 1, passed: true, namedRankEvidence: { evaluationReferences: ["EVALUATION-1"] } }]);
  rows.mockResolvedValue([]);
  const demoted = await readNamedDescendantRankRequirements(db, "version", "root", rules, range);
  expect(evaluatePromoterRules(rules, metrics, demoted)).toMatchObject([{ actual: 0, passed: false }]);
});
