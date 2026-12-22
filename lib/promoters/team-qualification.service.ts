/* eslint-disable @typescript-eslint/no-explicit-any -- generated Prisma delegates are validated at build time. */
import { createHash, randomUUID } from "node:crypto";
import { PromoterError } from "./errors";
import { validateStoredRankConfiguration } from "./rank-configuration";
import { Prisma, type PrismaClient, type PromoterQualificationRuleType } from "@prisma/client";
import { assertPromotersProductionReady, resolvePromotersGovernedReady } from "./production-readiness";

type Db = any; type Input = Record<string, any>;
const op = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/;
const month = /^\d{4}-(0[1-9]|1[0-2])$/;
const ref = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").toUpperCase()}`;
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function command(input: Input) { if (!op.test(input.operationId ?? "")) throw new PromoterError("PROMOTER_INVALID_COMMAND", "A stable operation ID is required."); }
export function promoterPeriodBounds(periodKey: string) { if (!month.test(periodKey)) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Period key must use YYYY-MM."); const [year, value] = periodKey.split("-").map(Number); return { start: new Date(Date.UTC(year, value - 1, 1)), end: new Date(Date.UTC(year, value, 1)) }; }
function minimum(configuration: any) { const value = configuration?.minimum; if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Qualification rule configuration requires a non-negative minimum."); return value; }

async function descendants(tx: Db, programVersionId: string, rootId: string, maxDepth: number, before?: Date) {
  const seen = new Set<string>([rootId]); let frontier = [rootId]; const result: string[] = [];
  for (let depth = 0; depth < maxDepth && frontier.length; depth += 1) {
    const edges = await tx.promoterTeamEdge.findMany({ where: { programVersionId, parentPromoterAccountId: { in: frontier }, ...(before ? { effectiveFrom: { lt: before }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gte: before } }] } : { effectiveFrom: { lte: new Date() }, effectiveUntil: null }) }, select: { childPromoterAccountId: true } });
    frontier = [...new Set<string>(edges.map((edge: any) => edge.childPromoterAccountId))].filter(id => !seen.has(id));
    frontier.forEach((id: string) => seen.add(id)); result.push(...frontier);
  }
  return result;
}

export type PromoterPeriodMetrics = Record<PromoterQualificationRuleType, number>;
const verified = ["QUALIFIED_HELD", "RELEASABLE", "RELEASED"] as const;
type PeriodRange = { start: Date; end: Date };

/** Read the same canonical evidence for live progress and closed-month evaluation.
 * Qualified targets use the qualification date, not the original sign-up date. */
export async function readPromoterPeriodMetrics(tx: Prisma.TransactionClient, programVersionId: string, promoterAccountId: string, range: PeriodRange, maxDepth = 12): Promise<PromoterPeriodMetrics> {
  const teamIds = await descendants(tx, programVersionId, promoterAccountId, Math.max(1, Math.min(12, Math.trunc(maxDepth) || 12)), range.end);
  const date = { gte: range.start, lt: range.end };
  const where: Prisma.PromoterQualificationWhereInput = { programVersionId, status: { in: [...verified] }, qualifiedAt: date, attribution: { promoterAccountId, status: "QUALIFIED" } };
  const [direct, activity, qualifications, teamQualified] = await Promise.all([
    tx.promoterAttribution.count({ where: { promoterAccountId, programVersionId, attributedAt: date, status: { in: ["ATTRIBUTED", "PENDING_QUALIFICATION", "QUALIFIED"] } } }),
    tx.promoterTouch.count({ where: { promoterAccountId, programVersionId, validityStatus: "VALID", occurredAt: date } }),
    tx.promoterQualification.aggregate({ where, _count: { _all: true }, _sum: { qualifyingAmount: true } }),
    teamIds.length ? tx.promoterQualification.count({ where: { ...where, attribution: { promoterAccountId: { in: teamIds }, status: "QUALIFIED" } } }) : Promise.resolve(0),
  ]);
  return { DIRECT_REFERRAL_COUNT: direct, QUALIFIED_TARGET_COUNT: qualifications._count._all, MONTHLY_ACTIVITY_COUNT: activity, TEAM_MEMBER_COUNT: teamIds.length, TEAM_QUALIFIED_COUNT: teamQualified, QUALIFYING_TRANSACTION_COUNT: qualifications._count._all, QUALIFYING_REVENUE_AMOUNT: Number(qualifications._sum.qualifyingAmount ?? 0) };
}

type Rule = { code: string; type: PromoterQualificationRuleType; required: boolean; configuration: Prisma.JsonValue };
type NamedRankRequirement = { rankCode: string; maxTeamDepth: number; periodKey: string; asOf: string; count: number; evaluationReferences: string[] };

/** A named descendant rank uses the immediately preceding completed month,
 * not a raw team transaction count or a rank computed later in this batch. */
export async function readNamedDescendantRankRequirements(
  tx: Prisma.TransactionClient, programVersionId: string, accountId: string,
  rules: readonly Rule[], range: PeriodRange,
): Promise<Record<string, NamedRankRequirement>> {
  const previous = new Date(Date.UTC(range.start.getUTCFullYear(), range.start.getUTCMonth() - 1, 1));
  const periodKey = previous.toISOString().slice(0, 7);
  const entries: [string, NamedRankRequirement][] = [];
  for (const rule of rules) {
    const configuration = rule.configuration as { requiredDescendantRankCode?: string; maxTeamDepth?: number } | null;
    const rankCode = configuration?.requiredDescendantRankCode;
    if (!rankCode) continue;
    const maxTeamDepth = configuration.maxTeamDepth;
    if (rule.type !== "TEAM_QUALIFIED_COUNT" || !maxTeamDepth || maxTeamDepth < 1 || maxTeamDepth > 12 || !Number.isInteger(maxTeamDepth)) {
      throw new PromoterError("PROMOTER_INVALID_COMMAND", "Invalid named descendant rank requirement.");
    }
    const ids = await descendants(tx, programVersionId, accountId, maxTeamDepth, range.end);
    const evaluations = ids.length ? await tx.promoterQualificationEvaluation.findMany({
      where: { programVersionId, promoterAccountId: { in: ids }, periodKey,
        status: "COMPLETED", qualified: true, evaluatedAt: { lt: range.end },
        rankDefinition: { code: rankCode } },
      select: { publicReference: true },
      orderBy: { publicReference: "asc" },
    }) : [];
    entries.push([rule.code, { rankCode, maxTeamDepth, periodKey, asOf: range.end.toISOString(),
      count: evaluations.length, evaluationReferences: evaluations.map(row => row.publicReference) }]);
  }
  return Object.fromEntries(entries);
}

export function evaluatePromoterRules(rules: readonly Rule[], metrics: PromoterPeriodMetrics, namedRanks: Record<string, NamedRankRequirement> = {}) {
  return rules.map(rule => {
    const threshold = minimum(rule.configuration);
    const configuredRank = (rule.configuration as { requiredDescendantRankCode?: string } | null)?.requiredDescendantRankCode;
    const evidence = configuredRank ? namedRanks[rule.code] : undefined;
    // Missing named-rank proof must never fall back to unrelated team activity.
    const actual = configuredRank ? evidence?.count ?? 0 : metrics[rule.type];
    return { ...(evidence ? { namedRankEvidence: evidence } : {}), code: rule.code, type: rule.type, required: rule.required, actual, minimum: threshold, passed: (!configuredRank || Boolean(evidence)) && actual >= threshold, remaining: Math.max(0, Math.round((threshold - actual) * 100) / 100) };
  });
}

type Rank = { code: string; displayName: string; rankOrder: number; qualificationRuleCodes: Prisma.JsonValue };
export function projectRankProgress(ranks: readonly Rank[], results: ReturnType<typeof evaluatePromoterRules>, latestRankOrder: number | null) {
  const next = [...ranks].sort((a, b) => a.rankOrder - b.rankOrder).find(rank => latestRankOrder === null || rank.rankOrder > latestRankOrder);
  const requiredCodes = new Set(Array.isArray(next?.qualificationRuleCodes) ? next.qualificationRuleCodes : []);
  return next ? { code: next.code, name: next.displayName, requirements: results.filter(rule => requiredCodes.has(rule.code)) } : null;
}

/** No evaluation or economic event is written by the promoter dashboard. */
export async function getPromoterProgrammeProgress(db: PrismaClient, accountId: string, now = new Date()) {
  const periodKey = now.toISOString().slice(0, 7);
  const period = promoterPeriodBounds(periodKey);
  const enrollments = await db.promoterEnrollment.findMany({
    where: { promoterAccountId: accountId, status: "ACTIVE", promoterAccount: { status: "ACTIVE" }, programVersion: { status: "ACTIVE", program: { status: "ACTIVE" }, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] } },
    select: { enrolledAt: true, programVersion: { select: { id: true, publicReference: true, startsAt: true, activatedAt: true, program: { select: { name: true, targetType: true } }, rankDefinitions: { orderBy: { rankOrder: "asc" } }, qualificationRules: true } } },
  });
  return Promise.all(enrollments.map(async ({ programVersion: version, enrolledAt }) => {
    const metrics = await readPromoterPeriodMetrics(db, version.id, accountId, { start: new Date(Math.max(period.start.getTime(), enrolledAt.getTime(), version.startsAt.getTime(), version.activatedAt?.getTime() ?? 0)), end: now });
    const evaluation = await db.promoterQualificationEvaluation.findFirst({
      where: { promoterAccountId: accountId, programVersionId: version.id, status: "COMPLETED", periodKey: { lt: periodKey } }, orderBy: { periodKey: "desc" }, select: { periodKey: true, qualified: true, rankDefinition: { select: { displayName: true, rankOrder: true } } },
    });
    // Legacy programmes with incomplete definitions may be readable, but never
    // advertise a projected rank from missing or malformed commercial terms.
    let results: ReturnType<typeof evaluatePromoterRules> = [];
    let nextRank: ReturnType<typeof projectRankProgress> = null;
    let configured = false;
    try {
      if (version.rankDefinitions.length && version.qualificationRules.length) {
        validateStoredRankConfiguration(version);
        const range = { start: period.start, end: now };
        const namedRanks = await readNamedDescendantRankRequirements(db, version.id, accountId, version.qualificationRules, range);
        results = evaluatePromoterRules(version.qualificationRules, metrics, namedRanks);
        nextRank = projectRankProgress(version.rankDefinitions, results, evaluation?.rankDefinition?.rankOrder ?? null);
        configured = true;
      }
    } catch (error) { if (!(error instanceof PromoterError)) throw error; }
    return { reference: version.publicReference, name: version.program.name, target: version.program.targetType, periodKey, metrics, configured, currentRank: evaluation?.rankDefinition?.displayName ?? null, evaluatedPeriod: evaluation?.periodKey ?? null, qualified: evaluation?.qualified ?? null, nextRank, mandatoryRequirements: results.filter(rule => rule.required) };
  }));
}

/** The team graph keeps closed historical edges and delegates structural cycle safety to PostgreSQL. */
export class PromoterTeamQualificationService {
  constructor(private readonly db: Db) {}

  async reparent(input: Input) {
    if (!await resolvePromotersGovernedReady({ db: this.db }).catch(() => false)) assertPromotersProductionReady(); command(input);
    if (!input.parentPromoterAccountId || !input.childPromoterAccountId || input.parentPromoterAccountId === input.childPromoterAccountId) throw new PromoterError("PROMOTER_INVALID_COMMAND", "A promoter cannot parent itself.");
    const requestHash = fingerprint({ ...input, requestHash: undefined });
    return this.db.$transaction(async (tx: Db) => {
      const replay = await tx.promoterTeamEdge.findUnique({ where: { operationId: input.operationId } });
      if (replay) { if (replay.requestHash !== requestHash) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Operation request conflict."); return replay; }
      const [version, parent, child] = await Promise.all([
        tx.promoterProgramVersion.findFirst({ where: { id: input.programVersionId, status: "ACTIVE", program: { status: "ACTIVE" }, startsAt: { lte: new Date() }, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] } }),
        tx.promoterAccount.findFirst({ where: { id: input.parentPromoterAccountId, status: "ACTIVE", enrollments: { some: { programVersionId: input.programVersionId, status: "ACTIVE" } } } }),
        tx.promoterAccount.findFirst({ where: { id: input.childPromoterAccountId, status: "ACTIVE", enrollments: { some: { programVersionId: input.programVersionId, status: "ACTIVE" } } } }),
      ]);
      if (!version || !parent || !child) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Active programme and promoter accounts are required for team membership.");
      await tx.promoterTeamEdge.updateMany({ where: { programVersionId: input.programVersionId, childPromoterAccountId: child.id, effectiveUntil: null }, data: { effectiveUntil: new Date() } });
      const edge = await tx.promoterTeamEdge.create({ data: { publicReference: ref("PTE"), programVersionId: input.programVersionId, parentPromoterAccountId: parent.id, childPromoterAccountId: child.id, attributionId: input.attributionId ?? null, operationId: input.operationId, requestHash, createdByUserId: input.actorUserId ?? null } });
      await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_PROGRAM_ENROLLED", aggregateReference: edge.publicReference, operationId: `event:${input.operationId}`, safePayload: { action: "TEAM_REPARENTED", parentPromoterAccountId: parent.id, childPromoterAccountId: child.id } } });
      return edge;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async team(programVersionId: string, promoterAccountId: string, maxDepth = 6) {
    if (!await resolvePromotersGovernedReady({ db: this.db }).catch(() => false)) assertPromotersProductionReady(); const depth = Math.max(1, Math.min(12, Number(maxDepth) || 6));
    const ids = await descendants(this.db, programVersionId, promoterAccountId, depth);
    const accounts = ids.length ? await this.db.promoterAccount.findMany({ where: { id: { in: ids } }, select: { publicReference: true, displayName: true, status: true } }) : [];
    return { maxDepth: depth, members: accounts };
  }

  async evaluatePeriod(input: Input) {
    if (!await resolvePromotersGovernedReady({ db: this.db }).catch(() => false)) assertPromotersProductionReady(); command(input); const range = promoterPeriodBounds(input.periodKey); if (range.end > new Date()) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Only a completed calendar month can be evaluated."); const requestHash = input.requestHash ?? fingerprint(input);
    try { return await this.db.$transaction(async (tx: Db) => {
      const replay = await tx.promoterQualificationEvaluation.findUnique({ where: { operationId: input.operationId } });
      if (replay) { if (replay.requestHash !== requestHash) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Operation request conflict."); return replay; }
      const existing = await tx.promoterQualificationEvaluation.findUnique({ where: { promoterAccountId_programVersionId_periodKey: { promoterAccountId: input.promoterAccountId, programVersionId: input.programVersionId, periodKey: input.periodKey } } });
      if (existing) return existing;
      const enrolment = await tx.promoterEnrollment.findFirst({ where: { promoterAccountId: input.promoterAccountId, programVersionId: input.programVersionId, status: "ACTIVE" } });
      const version = await tx.promoterProgramVersion.findFirst({ where: { id: input.programVersionId, status: { in: ["ACTIVE", "PAUSED", "ENDED"] } }, include: { qualificationRules: true, rankDefinitions: { orderBy: { rankOrder: "asc" } } } });
      if (!enrolment || !version || !version.rankDefinitions.length || !version.qualificationRules.length) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "An enrolled promoter and effective programme version are required.");
      validateStoredRankConfiguration(version);
      const effectiveStart = new Date(Math.max(range.start.getTime(), enrolment.enrolledAt.getTime(), version.startsAt.getTime(), version.activatedAt?.getTime() ?? 0));
      const effectiveEnd = new Date(Math.min(range.end.getTime(), version.endsAt?.getTime() ?? Infinity, version.endedAt?.getTime() ?? Infinity));
      if (effectiveStart >= effectiveEnd) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "The enrolment and programme were not effective in this period.");
      const metrics = await readPromoterPeriodMetrics(tx, version.id, input.promoterAccountId, { start: effectiveStart, end: effectiveEnd });
      const namedRanks = await readNamedDescendantRankRequirements(tx, version.id, input.promoterAccountId, version.qualificationRules, { start: range.start, end: effectiveEnd });
      const ruleResults = evaluatePromoterRules(version.qualificationRules, metrics, namedRanks);
      const resultsByCode = new Map(ruleResults.map((item: any) => [item.code, item]));
      const qualifiedAll = ruleResults.filter((item: any) => item.required).every((item: any) => item.passed);
      const rank = version.rankDefinitions.filter((item: any) => Array.isArray(item.qualificationRuleCodes) && item.qualificationRuleCodes.every((ruleCode: string) => (resultsByCode.get(ruleCode) as any)?.passed)).at(-1) ?? null;
      const row = await tx.promoterQualificationEvaluation.create({ data: { publicReference: ref("PQE"), promoterAccountId: input.promoterAccountId, programVersionId: version.id, periodKey: input.periodKey, qualified: qualifiedAll, rankDefinitionId: rank?.id ?? null, result: { periodKey: input.periodKey, programVersionReference: version.publicReference, commissionPlanVersionId: version.commissionPlanVersionId, metrics, rules: ruleResults, rank: rank ? { code: rank.code, displayName: rank.displayName } : null }, operationId: input.operationId, requestHash } });
      await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_QUALIFICATION_CONFIRMED", aggregateReference: row.publicReference, operationId: `event:${input.operationId}`, safePayload: { action: "PERIOD_EVALUATED", periodKey: input.periodKey, qualified: qualifiedAll, rankReference: rank?.publicReference ?? null } } });
      return row;
    }); } catch (error: any) {
      if (error?.code === "P2002") { const existing = await this.db.promoterQualificationEvaluation.findUnique({ where: { promoterAccountId_programVersionId_periodKey: { promoterAccountId: input.promoterAccountId, programVersionId: input.programVersionId, periodKey: input.periodKey } } }); if (existing) return existing; }
      throw error;
    }
  }
}
