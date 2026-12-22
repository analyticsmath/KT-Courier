import { isPromoterProgrammePlan } from "./revenue-funding-policy";
/* eslint-disable @typescript-eslint/no-explicit-any -- generated Prisma delegates are validated at build time. */
import { createHash, randomUUID } from "node:crypto";
import { assertPromoterEventMatchesTarget } from "./policy";
import { PromoterError } from "./errors";
import { validateSupplementalRewards } from "./supplemental-reward-policy";
import { assertProgrammeDates, validateRankConfiguration, validateStoredRankConfiguration } from "./rank-configuration";
import { writeDraftRankConfiguration } from "./rank-configuration-persistence";
import { Prisma } from "@prisma/client";
import { assertPromotersProductionReady, resolvePromotersGovernedReady } from "./production-readiness";

type Db = any;
type Input = Record<string, any>;
const operation = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/;
const reference = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").toUpperCase()}`;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function command(input: Input) { if (!operation.test(input.operationId ?? "")) throw new PromoterError("PROMOTER_INVALID_COMMAND", "A stable operation ID is required."); }
/** Creates an effective-dated draft with immutable rank and rule definitions. */
export class PromoterProgrammeConfigService {
  constructor(private readonly db: Db) {}

  async createVersion(input: Input) {
    if (!await resolvePromotersGovernedReady({ db: this.db }).catch(() => false)) assertPromotersProductionReady(); command(input); const configuration = validateRankConfiguration(input);
    const rewards = validateSupplementalRewards(input, configuration.rankDefinitions, input.qualifyingEventType);
    assertProgrammeDates(new Date(input.startsAt), input.endsAt ? new Date(input.endsAt) : null);
    const requestHash = hash({ ...input, requestHash: undefined });
    return this.db.$transaction(async (tx: Db) => {
      const intent = await tx.promoterEventIntent.findUnique({ where: { operationId: `event:${input.operationId}` } });
      if (intent) { if (intent.safePayload?.requestHash !== requestHash) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Programme version operation conflict."); const replay = await tx.promoterProgramVersion.findUnique({ where: { publicReference: intent.aggregateReference } }); if (replay) return replay; throw new PromoterError("PROMOTER_INVALID_COMMAND", "Programme version operation has no matching version."); }
      const programme = await tx.promoterProgram.findFirst({ where: { publicReference: input.programReference } });
      if (!programme) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Promoter programme was not found.");
      if (!["DRAFT", "ENDED", "REJECTED"].includes(programme.status)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "End the current programme before drafting replacement terms.");
      const openDraft = await tx.promoterProgramVersion.findFirst({ where: { programId: programme.id, status: "DRAFT" } });
      if (openDraft) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Edit and submit the existing programme draft instead.");
      if (input.targetType && input.targetType !== programme.targetType) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Programme target type cannot change across versions.");
      assertPromoterEventMatchesTarget(programme.targetType, input.qualifyingEventType);
      const latest = await tx.promoterProgramVersion.aggregate({ where: { programId: programme.id }, _max: { versionNumber: true } });
      const current = await tx.promoterProgramVersion.findFirst({ where: { programId: programme.id, status: { in: ["APPROVED", "ACTIVE", "PAUSED"] }, OR: [{ endsAt: null }, { endsAt: { gt: new Date(input.startsAt) } }] } });
      const prior = await tx.promoterProgramVersion.findFirst({ where: { programId: programme.id, status: "ENDED", endedAt: { gt: new Date(input.startsAt) } } });
      if (prior) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Replacement terms cannot begin before the previous programme ended.");
      if (current) throw new PromoterError("PROMOTER_INVALID_COMMAND", "End the current effective version before creating an overlapping version.");
      const version = await tx.promoterProgramVersion.create({ data: {
        publicReference: input.publicReference ?? reference("PPV"), programId: programme.id, versionNumber: (latest._max.versionNumber ?? 0) + 1,
        status: "DRAFT", draftedByUserId: input.actorUserId, attributionWindowDays: input.attributionWindowDays, qualifyingEventType: input.qualifyingEventType,
        qualificationHoldDays: input.qualificationHoldDays, commissionPlanVersionId: input.commissionPlanVersionId,
        maximumQualificationsPerPromoter: input.maximumQualificationsPerPromoter ?? null, maximumQualificationsPerDay: input.maximumQualificationsPerDay ?? null,
        maximumQualificationsPerSubject: input.maximumQualificationsPerSubject ?? null, geographicPolicyVersion: input.geographicPolicyVersion,
        fraudPolicyVersion: input.fraudPolicyVersion, disclosurePolicyVersion: input.disclosurePolicyVersion, reversalPolicyVersion: input.reversalPolicyVersion,
        legalTermsVersion: input.legalTermsVersion, teamRules: rewards.teamRules ?? { rewards: [] }, bonusRules: rewards.bonusRules ?? { rewards: [] }, startsAt: new Date(input.startsAt), endsAt: input.endsAt ? new Date(input.endsAt) : null,
      } });
      await writeDraftRankConfiguration(tx, version.id, configuration);
      // A replacement begins a new review only after the previous programme has ended or was rejected.
      if (["ENDED", "REJECTED"].includes(programme.status)) await tx.promoterProgram.update({ where: { id: programme.id }, data: { status: "DRAFT" } });
      await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_PROGRAM_ENROLLED", aggregateReference: version.publicReference, operationId: `event:${input.operationId}`, safePayload: { action: "PROGRAMME_VERSION_DRAFTED", requestHash } } });
      return version;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async activateVersion(input: Input) {
    if (!await resolvePromotersGovernedReady({ db: this.db }).catch(() => false)) assertPromotersProductionReady(); command(input);
    return this.db.$transaction(async (tx: Db) => {
      const version = await tx.promoterProgramVersion.findFirst({ where: { publicReference: input.versionReference }, include: { rankDefinitions: true, qualificationRules: true } });
      if (!version || version.status !== "APPROVED" || !version.rankDefinitions.length || !version.qualificationRules.length) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Only an approved complete programme version may activate.");
      validateStoredRankConfiguration(version);
      assertProgrammeDates(version.startsAt, version.endsAt);
      if (version.endsAt && version.endsAt <= new Date()) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "The programme effective period has already ended.");
      const programme = await tx.promoterProgram.findUnique({ where: { id: version.programId } });
      const plan = await tx.commissionPlan.findUnique({ where: { id: version.commissionPlanVersionId }, include: { rules: true } });
      if (!programme || !isPromoterProgrammePlan(plan, programme.code, version.startsAt, version.endsAt)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "The programme must have its own independently approved active reward plan covering its effective dates.");
      const existing = await tx.promoterProgramVersion.findFirst({ where: { programId: version.programId, status: "ACTIVE", id: { not: version.id }, OR: [{ endsAt: null }, { endsAt: { gt: version.startsAt } }] } });
      if (existing) throw new PromoterError("PROMOTER_INVALID_COMMAND", "An overlapping programme version is already active.");
      const row = await tx.promoterProgramVersion.update({ where: { id: version.id }, data: { status: "ACTIVE", activatedAt: new Date() } });
      await tx.promoterProgram.update({ where: { id: version.programId }, data: { status: "ACTIVE" } });
      await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_PROGRAM_ENROLLED", aggregateReference: row.publicReference, operationId: `event:${input.operationId}`, safePayload: { action: "PROGRAMME_VERSION_ACTIVATED", actorUserId: input.actorUserId ?? null } } });
      return row;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async getVersion(referenceValue: string) {
    if (!await resolvePromotersGovernedReady({ db: this.db }).catch(() => false)) assertPromotersProductionReady();
    return this.db.promoterProgramVersion.findFirst({ where: { publicReference: referenceValue }, include: { program: true, rankDefinitions: { orderBy: { rankOrder: "asc" } }, qualificationRules: { orderBy: { code: "asc" } } } });
  }
}
