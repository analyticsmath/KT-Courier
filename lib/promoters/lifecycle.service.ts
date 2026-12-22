import { isPromoterProgrammePlan, hasReviewedPromoterCompliance, hasCurrentPromoterAgreement } from "./revenue-funding-policy";
/* eslint-disable @typescript-eslint/no-explicit-any -- generated Prisma delegates are intentionally deferred. */
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { assertInternalDestination, assertPromoterActivationEligibility, assertPromoterTargetAvailable, assertPromoterEventMatchesTarget } from "./policy";
import { PromoterError } from "./errors";
import { validateSupplementalRewards } from "./supplemental-reward-policy";
import { assertProgrammeDates, validateRankConfiguration, validateStoredRankConfiguration } from "./rank-configuration";
import { writeDraftRankConfiguration } from "./rank-configuration-persistence";
import { assertPromotersProductionReady, resolvePromotersGovernedReady } from "./production-readiness";
import { fingerprintPromoterCode, hmacPromoterCode, maskPromoterCode, normalizePromoterCode, signPromoterReferralToken } from "./code-security";

type Db = any;
type Command = Record<string, any>;
const ref = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").toUpperCase()}`;
const operationId = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const gate = async (db: Db) => { if (!await resolvePromotersGovernedReady({ db }).catch(() => false)) assertPromotersProductionReady(); };
const event = (tx: Db, eventType: string, aggregateReference: string, operationId: string) => tx.promoterEventIntent.create({ data: { eventType, aggregateReference, operationId, safePayload: { phase: 25 } } });
function validOperation(input: Command) { if (!operationId.test(input.operationId ?? "")) throw new PromoterError("PROMOTER_INVALID_COMMAND", "A stable operation ID is required."); }
const accountTransitions: Record<string, readonly string[]> = {
  APPLIED: ["APPROVED", "CHANGES_REQUIRED", "TERMINATED"],
  CHANGES_REQUIRED: ["APPROVED", "TERMINATED"],
  APPROVED: ["ACTIVE", "TERMINATED"],
  ACTIVE: ["SUSPENDED", "TERMINATED"],
  SUSPENDED: ["TERMINATED"],
  TERMINATED: [],
};
const programTransitions: Record<string, readonly string[]> = {
  DRAFT: ["UNDER_REVIEW"],
  UNDER_REVIEW: ["APPROVED", "REJECTED"],
  APPROVED: ["ACTIVE"],
  ACTIVE: ["PAUSED", "ENDED"],
  PAUSED: ["ACTIVE", "ENDED"],
  ENDED: [],
  RETIRED: [],
  REJECTED: [],
};
function assertAccountTransition(account: Command, nextStatus: string, allowedStatuses: readonly string[]) {
  if (!account || !allowedStatuses.includes(account.status) || !accountTransitions[account.status]?.includes(nextStatus)) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Promoter account lifecycle transition is not allowed.");
}

/** Canonical Phase 25 lifecycle. Every mutation is durable, replay-aware and gated. */
export class PromoterLifecycleService {
  constructor(private readonly db: Db) {}

  async submitPromoterApplication(input: Command) {
    await gate(this.db); validOperation(input); const requestHash = input.requestHash ?? hash(input);
    return this.db.$transaction(async (tx: Db) => {
      const existing = await tx.promoterAccount.findUnique({ where: { userId: input.userId } });
      if (existing) { if (existing.operationId === input.operationId && existing.requestHash === requestHash) return existing; throw new PromoterError("PROMOTER_INVALID_COMMAND", "A promoter application already exists."); }
      const account = await tx.promoterAccount.create({ data: { publicReference: ref("PRA"), userId: input.userId, legalName: input.legalName.trim(), displayName: input.displayName?.trim() || null, status: "APPLIED", operationId: input.operationId, requestHash } });
      await event(tx, "PROMOTER_APPLICATION_SUBMITTED", account.publicReference, `event:${input.operationId}`); return account;
    });
  }
  async reviewPromoterApplication(input: Command) { await gate(this.db); validOperation(input); return this.changeAccount(input, input.approved ? "APPROVED" : "CHANGES_REQUIRED", input.approved ? "PROMOTER_APPROVED" : "PROMOTER_CHANGES_REQUIRED", { approvedAt: input.approved ? new Date() : null }, ["APPLIED", "CHANGES_REQUIRED"]); }
  async acceptPromoterAgreement(input: Command) {
    await gate(this.db); validOperation(input); return this.db.$transaction(async (tx: Db) => {
      const version = await tx.promoterAgreementVersion.findFirst({ where: { id: input.agreementVersionId, status: "ACTIVE", effectiveFrom: { lte: new Date() }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: new Date() } }] } });
      if (!version) throw new PromoterError("PROMOTER_AGREEMENT_REQUIRED", "The current promoter agreement must be accepted.");
      const account = await tx.promoterAccount.findUnique({ where: { id: input.promoterAccountId } }); if (!account) throw new PromoterError("PROMOTER_FORBIDDEN", "Promoter account not found.");
      const previous = await tx.promoterAgreementAcceptance.findUnique({ where: { operationId: input.operationId } });
      if (previous) { if (previous.promoterAccountId !== account.id || previous.agreementVersionId !== version.id || previous.requestHash !== (input.requestHash ?? hash(input))) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Operation conflict."); return previous; }
      const existing = await tx.promoterAgreementAcceptance.findUnique({ where: { promoterAccountId_agreementVersionId: { promoterAccountId: account.id, agreementVersionId: version.id } } });
      if (existing) return existing;
      const acceptance = await tx.promoterAgreementAcceptance.create({ data: { promoterAccountId: account.id, agreementVersionId: version.id, acceptanceEvidence: { acceptedAt: new Date().toISOString(), source: "PROMOTER" }, operationId: input.operationId, requestHash: input.requestHash ?? hash(input) } });
      await tx.promoterAccount.update({ where: { id: account.id }, data: { agreementStatus: "ACCEPTED" } }); return acceptance;
    });
  }
  async activatePromoterAccount(input: Command) {
    await gate(this.db); validOperation(input);
    return this.db.$transaction(async (tx: Db) => {
      const account = await tx.promoterAccount.findUnique({ where: { id: input.promoterAccountId }, include: { fraudCases: { where: { status: { in: ["OPEN", "UNDER_REVIEW", "ACTION_REQUIRED", "CONFIRMED"] } } } } });
      if (!account || account.fraudCases.length) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Promoter account has unresolved eligibility review.");
      assertPromoterActivationEligibility(account);
      if (!hasReviewedPromoterCompliance(account.complianceEvidence) || !await hasCurrentPromoterAgreement(tx, account.id)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Independent compliance review and the current agreement are required.");
      const result = await tx.promoterAccount.update({ where: { id: account.id }, data: { status: "ACTIVE", activatedAt: new Date() } });
      await event(tx, "PROMOTER_ACTIVATED", result.publicReference, input.operationId);
      return result;
    });
  }
  async requestPromoterAccountChanges(input: Command) { return this.changeAccount(input, "CHANGES_REQUIRED", "PROMOTER_CHANGES_REQUIRED", { approvedAt: null }, ["APPLIED", "CHANGES_REQUIRED"]); }
  async suspendPromoterAccount(input: Command) { return this.changeAccount(input, "SUSPENDED", "PROMOTER_SUSPENDED", { suspendedAt: new Date() }, ["ACTIVE"]); }
  async terminatePromoterAccount(input: Command) { return this.changeAccount(input, "TERMINATED", "PROMOTER_TERMINATED", { terminatedAt: new Date() }, ["APPLIED", "CHANGES_REQUIRED", "APPROVED", "ACTIVE", "SUSPENDED"]); }
  private async changeAccount(input: Command, status: string, eventType: string, data: Command, allowedStatuses: readonly string[]) { await gate(this.db); validOperation(input); return this.db.$transaction(async (tx: Db) => { const current = await tx.promoterAccount.findUnique({ where: { id: input.promoterAccountId } }); assertAccountTransition(current, status, allowedStatuses); const account = await tx.promoterAccount.update({ where: { id: input.promoterAccountId }, data: { ...data, status } }); await event(tx, eventType, account.publicReference, input.operationId); return account; }); }

  async createPromoterProgramDraft(input: Command) {
    await gate(this.db); validOperation(input); assertPromoterTargetAvailable(input.targetType);
    assertPromoterEventMatchesTarget(input.targetType, input.versionTerms.qualifyingEventType);
    assertProgrammeDates(input.versionTerms.startsAt, input.versionTerms.endsAt);
    const configuration = validateRankConfiguration(input);
    const rewards = validateSupplementalRewards(input.versionTerms, configuration.rankDefinitions, input.versionTerms.qualifyingEventType);
    const requestHash = hash({ ...input, requestHash: undefined });
    return this.db.$transaction(async (tx: Db) => {
      const replay = await tx.promoterEventIntent.findUnique({ where: { operationId: `program:${input.operationId}` } });
      if (replay) {
        if (replay.safePayload?.requestHash !== requestHash) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Programme operation was already used for different terms.");
        return tx.promoterProgram.findUnique({ where: { publicReference: replay.aggregateReference } });
      }
      const program = await tx.promoterProgram.create({ data: { publicReference: ref("PPG"), code: input.code.trim().toUpperCase(), name: input.name.trim(), targetType: input.targetType, status: "DRAFT" } });
      const version = await tx.promoterProgramVersion.create({ data: { publicReference: ref("PPV"), programId: program.id, versionNumber: 1, status: "DRAFT", ...input.versionTerms, teamRules: rewards.teamRules ?? { rewards: [] }, bonusRules: rewards.bonusRules ?? { rewards: [] }, draftedByUserId: input.actorUserId } });
      await writeDraftRankConfiguration(tx, version.id, configuration);
      await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_PROGRAM_ENROLLED", aggregateReference: program.publicReference, operationId: `program:${input.operationId}`, safePayload: { phase: 25, requestHash } } });
      return { ...program, version };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
  async submitPromoterProgram(input: Command) {
    await gate(this.db); validOperation(input);
    return this.db.$transaction(async (tx: Db) => {
      const program = await tx.promoterProgram.findUnique({ where: { id: input.programId } });
      const version = await tx.promoterProgramVersion.findUnique({ where: { id: input.programVersionId }, include: { rankDefinitions: true, qualificationRules: true } });
      if (!input.actorUserId || !program || program.status !== "DRAFT" || version?.programId !== program.id || version.status !== "DRAFT") throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Only a complete draft may be submitted.");
      assertPromoterEventMatchesTarget(program.targetType, version.qualifyingEventType);
      validateStoredRankConfiguration(version);
      assertProgrammeDates(version.startsAt, version.endsAt);
      await tx.promoterProgramVersion.update({ where: { id: version.id }, data: { submittedByUserId: input.actorUserId } });
      return tx.promoterProgram.update({ where: { id: program.id }, data: { status: "UNDER_REVIEW" } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
  async approvePromoterProgram(input: Command) { await gate(this.db); validOperation(input); if (input.createdByUserId === input.approvedByUserId) throw new PromoterError("PROMOTER_FORBIDDEN", "Program creators may not self-approve."); return this.db.$transaction(async (tx: Db) => { const existing = await tx.promoterProgram.findUnique({ where: { id: input.programId } }); const version = await tx.promoterProgramVersion.findUnique({ where: { id: input.programVersionId }, include: { rankDefinitions: true, qualificationRules: true } }); if (!existing || !version || version.programId !== existing.id || existing.status !== "UNDER_REVIEW" || version.status !== "DRAFT") throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Only a submitted program draft may be approved."); assertPromoterTargetAvailable(existing.targetType); if (!version.submittedByUserId || [version.draftedByUserId, version.submittedByUserId].includes(input.approvedByUserId)) throw new PromoterError("PROMOTER_FORBIDDEN", "A separate administrator must approve the submitted terms."); assertPromoterEventMatchesTarget(existing.targetType, version.qualifyingEventType); const rewardPlan = await tx.commissionPlan.findUnique({ where: { id: version.commissionPlanVersionId }, include: { rules: true } }); if (!isPromoterProgrammePlan(rewardPlan, existing.code, version.startsAt, version.endsAt)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Select an active independently approved reward plan for this programme and its effective dates before approval."); validateStoredRankConfiguration(version); const program = await tx.promoterProgram.update({ where: { id: input.programId }, data: { status: "APPROVED" } }); const approvedVersion = await tx.promoterProgramVersion.update({ where: { id: input.programVersionId }, data: { status: "APPROVED", approvedAt: new Date(), approvedByUserId: input.approvedByUserId } }); await event(tx, "PROMOTER_PROGRAM_ENROLLED", approvedVersion.publicReference, input.operationId); return program; }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }); }
  async activatePromoterProgram(input: Command) { await gate(this.db); const program = await this.db.promoterProgram.findUnique({ where: { id: input.programId } }); if (!program) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Program not found."); assertPromoterTargetAvailable(program.targetType); return this.changeProgram(input, "ACTIVE", "APPROVED", "ACTIVE"); }
  async pausePromoterProgram(input: Command) { return this.changeProgram(input, "PAUSED", "ACTIVE", "PAUSED"); }
  async endPromoterProgram(input: Command) { return this.changeProgram(input, "ENDED", ["ACTIVE", "PAUSED"], "ENDED"); }
  async rejectPromoterProgram(input: Command) { return this.changeProgram(input, "REJECTED", "UNDER_REVIEW", "REJECTED"); }
  /** Commercial terms are draft-only. Approved versions are never edited in place. */
  async updatePromoterProgramDraft(input: Command) {
    await gate(this.db); validOperation(input); assertPromoterTargetAvailable(input.targetType);
    return this.db.$transaction(async (tx: Db) => {
      const program = await tx.promoterProgram.findUnique({ where: { id: input.programId } });
      const version = await tx.promoterProgramVersion.findUnique({ where: { id: input.programVersionId }, include: { rankDefinitions: true, qualificationRules: true } });
      if (!program || !version || version.programId !== program.id || program.status !== "DRAFT" || version.status !== "DRAFT") throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Only draft commercial terms may be changed.");
      assertPromoterEventMatchesTarget(input.targetType, input.versionTerms.qualifyingEventType);
      assertProgrammeDates(input.versionTerms.startsAt, input.versionTerms.endsAt);
      if (version.versionNumber > 1 && (input.code.trim().toUpperCase() !== program.code || input.targetType !== program.targetType)) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Programme identity and acquisition target cannot change across versions.");
      const configuration = validateRankConfiguration(input);
    const rewards = validateSupplementalRewards(input.versionTerms, configuration.rankDefinitions, input.versionTerms.qualifyingEventType);
      await writeDraftRankConfiguration(tx, version.id, configuration, true);
      await tx.promoterProgram.update({ where: { id: program.id }, data: { code: input.code.trim().toUpperCase(), name: input.name.trim(), targetType: input.targetType } });
      return tx.promoterProgramVersion.update({ where: { id: version.id }, data: { ...input.versionTerms, teamRules: rewards.teamRules ?? { rewards: [] }, bonusRules: rewards.bonusRules ?? { rewards: [] }, endsAt: input.versionTerms.endsAt ?? null, maximumQualificationsPerPromoter: input.versionTerms.maximumQualificationsPerPromoter ?? null, maximumQualificationsPerDay: input.versionTerms.maximumQualificationsPerDay ?? null, maximumQualificationsPerSubject: input.versionTerms.maximumQualificationsPerSubject ?? null, draftedByUserId: input.actorUserId, submittedByUserId: null } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
  private async changeProgram(input: Command, status: string, expected?: string | readonly string[], versionStatus?: string) { await gate(this.db); validOperation(input); return this.db.$transaction(async (tx: Db) => { const program = await tx.promoterProgram.findUnique({ where: { id: input.programId } }); const allowedFrom = expected ? (Array.isArray(expected) ? expected : [expected]) : undefined; if (!program || (allowedFrom && !allowedFrom.includes(program.status)) || !programTransitions[program.status]?.includes(status)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Program transition is not allowed."); if (status === "ACTIVE" && !input.programVersionId) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Select an approved programme version before activation."); if (input.programVersionId && versionStatus) { const version = await tx.promoterProgramVersion.findUnique({ where: { id: input.programVersionId }, include: { rankDefinitions: true, qualificationRules: true } }); if (!version || version.programId !== program.id || !["DRAFT", "APPROVED", "ACTIVE", "PAUSED"].includes(version.status)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Program version does not belong to the transition."); if (status === "ACTIVE") { const plan = await tx.commissionPlan.findUnique({ where: { id: version.commissionPlanVersionId }, include: { rules: true } }); if (version.status !== "APPROVED" || !isPromoterProgrammePlan(plan, program.code, version.startsAt, version.endsAt)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "The independently approved reward plan must remain active and cover the programme effective dates."); validateStoredRankConfiguration(version); assertProgrammeDates(version.startsAt, version.endsAt); if (version.endsAt && version.endsAt <= new Date()) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "The programme effective period has already ended."); } await tx.promoterProgramVersion.update({ where: { id: input.programVersionId }, data: { status: versionStatus, ...(status === "ACTIVE" ? { activatedAt: new Date() } : {}), ...(status === "PAUSED" ? { pausedAt: new Date() } : {}), ...(status === "ENDED" ? { endedAt: new Date() } : {}) } }); } return tx.promoterProgram.update({ where: { id: input.programId }, data: { status } }); }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }); }
  async enrollPromoterInProgram(input: Command) { await gate(this.db); validOperation(input); return this.db.$transaction(async (tx: Db) => { const account = await tx.promoterAccount.findUnique({ where: { id: input.promoterAccountId } }); const version = await tx.promoterProgramVersion.findUnique({ where: { id: input.programVersionId }, include: { rankDefinitions: true, qualificationRules: true } }); if (!account || account.status !== "ACTIVE" || !version || version.status !== "ACTIVE" || version.startsAt > new Date() || (version.endsAt && version.endsAt <= new Date())) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Active account and program version are required."); const found = await tx.promoterEnrollment.findUnique({ where: { promoterAccountId_programVersionId: { promoterAccountId: account.id, programVersionId: version.id } } }); if (found) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Duplicate active enrolment is not allowed."); const programme = await tx.promoterProgram.findUnique({ where: { id: version.programId } }); const plan = await tx.commissionPlan.findUnique({ where: { id: version.commissionPlanVersionId }, include: { rules: true } }); if (!programme || programme.status !== "ACTIVE" || !isPromoterProgrammePlan(plan, programme.code, version.startsAt, version.endsAt)) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "An active approved programme reward plan is required for new enrolment."); validateStoredRankConfiguration(version); const enrollment = await tx.promoterEnrollment.create({ data: { publicReference: ref("PEN"), promoterAccountId: account.id, programVersionId: version.id, status: "ACTIVE", operationId: input.operationId, requestHash: input.requestHash ?? hash(input) } }); await event(tx, "PROMOTER_PROGRAM_ENROLLED", enrollment.publicReference, `event:${input.operationId}`); return enrollment; }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }); }
  async suspendPromoterEnrollment(input: Command) { return this.changeEnrollment(input, "SUSPENDED"); }
  async endPromoterEnrollment(input: Command) { return this.changeEnrollment(input, "ENDED"); }
  private async changeEnrollment(input: Command, status: string) { await gate(this.db); validOperation(input); return this.db.$transaction(async (tx: Db) => { const enrollment = await tx.promoterEnrollment.findUnique({ where: { id: input.enrollmentId } }); const allowed = status === "SUSPENDED" ? ["ACTIVE"] : ["ACTIVE", "SUSPENDED"]; if (!enrollment || !allowed.includes(enrollment.status)) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Enrolment lifecycle transition is not allowed."); return tx.promoterEnrollment.update({ where: { id: input.enrollmentId }, data: { status, ...(status === "SUSPENDED" ? { suspendedAt: new Date() } : { endedAt: new Date() }) } }); }); }

  async createPromoterChannel(input: Command) {
    await gate(this.db); validOperation(input);
    if (!new Set(["PERSONAL_LINK", "SOCIAL_MEDIA", "OFFLINE", "PARTNER_CHANNEL"]).has(input.channelType) || typeof input.name !== "string" || input.name.trim().length < 2 || input.name.trim().length > 120) throw new PromoterError("PROMOTER_INVALID_COMMAND", "A valid owned promoter channel is required.");
    const enrollment = await this.db.promoterEnrollment.findFirst({ where: { id: input.enrollmentId, promoterAccountId: input.promoterAccountId, status: "ACTIVE", promoterAccount: { status: "ACTIVE" } } });
    if (!enrollment) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "An active owned enrolment is required.");
    return this.db.promoterChannel.create({ data: { publicReference: ref("PCH"), promoterAccountId: input.promoterAccountId, enrollmentId: enrollment.id, name: input.name.trim(), channelType: input.channelType, status: "ACTIVE" } });
  }

  async updatePromoterProfile(input: Command) {
    await gate(this.db); validOperation(input);
    const displayName = typeof input.displayName === "string" ? input.displayName.trim() : undefined;
    if (displayName !== undefined && (displayName.length < 2 || displayName.length > 120)) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Profile display name is invalid.");
    return this.db.promoterAccount.update({ where: { id: input.promoterAccountId }, data: { ...(displayName !== undefined ? { displayName } : {}) } });
  }

  async updatePromoterCompliance(input: Command) {
    await gate(this.db); validOperation(input);
    const { identityStatus, taxProfileStatus, payoutReadinessStatus } = input;
    if (!["PENDING", "VERIFIED"].includes(identityStatus) || !["PENDING", "READY"].includes(taxProfileStatus) || !["PENDING", "READY"].includes(payoutReadinessStatus) || !/^[A-Za-z0-9._:-]{6,160}$/.test(input.evidenceReference ?? "")) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Review actual verification evidence and enter its bounded reference.");
    return this.db.$transaction(async (tx: Db) => {
      const [actor, account] = await Promise.all([tx.user.findUnique({ where: { id: input.actorUserId }, select: { id: true, role: true, status: true } }), tx.promoterAccount.findUnique({ where: { id: input.promoterAccountId } })]);
      if (!actor || !["ADMIN", "SUPER_ADMIN"].includes(actor.role) || actor.status !== "ACTIVE" || !account || actor.id === account.userId) throw new PromoterError("PROMOTER_FORBIDDEN", "Only an authorized administrator may review promoter compliance.");
      const recorded = await tx.promoterAccount.update({ where: { id: account.id }, data: { identityStatus, taxProfileStatus, payoutReadinessStatus, complianceEvidence: { evidenceReference: input.evidenceReference, reviewedByUserId: actor.id, reviewedAt: new Date().toISOString() } } });
      await tx.adminActivityLog.create({ data: { actorUserId: actor.id, action: "UPDATE", entityType: "PromoterAccount", entityId: account.id, message: "Promoter compliance reviewed", metadata: { operationId: input.operationId, identityStatus, taxProfileStatus, payoutReadinessStatus } } });
      return recorded;
    });
  }

  async createPromoterReferralCode(input: Command) {
    await gate(this.db); validOperation(input); const code = normalizePromoterCode(input.code);
    const now = new Date();
    if (input.expiresAt && input.expiresAt <= now) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Referral expiry must be in the future.");
    return this.db.$transaction(async (tx: Db) => {
      const eligible = await tx.promoterEnrollment.findFirst({ where: { id: input.enrollmentId, promoterAccountId: input.promoterAccountId, status: "ACTIVE", promoterAccount: { status: "ACTIVE" }, programVersion: { status: "ACTIVE", startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] } } });
      if (!eligible) throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "An active promoter enrolment is required.");
      const codeHmac = hmacPromoterCode(code);
      // Globally serialize code allocation across users and concurrent retries.
      await tx.$queryRaw(Prisma.sql`SELECT TRUE AS locked FROM pg_advisory_xact_lock(hashtextextended(${codeHmac}, 0))`);
      const existing = await tx.promoterReferralCode.findMany({ where: { codeHmac }, take: 2 });
      if (existing.length) {
        const previous = existing[0];
        if (existing.length === 1 && previous.status === "ACTIVE" && previous.promoterAccountId === input.promoterAccountId && previous.enrollmentId === input.enrollmentId && previous.channelId === (input.channelId ?? null) && (previous.expiresAt?.getTime() ?? null) === (input.expiresAt?.getTime() ?? null)) return previous;
        throw new PromoterError("PROMOTER_INVALID_COMMAND", "Choose a different referral code.");
      }
      return tx.promoterReferralCode.create({ data: { publicReference: ref("PRC"), promoterAccountId: input.promoterAccountId, enrollmentId: input.enrollmentId, channelId: input.channelId ?? null, codeHmac, codeFingerprint: fingerprintPromoterCode(code), maskedDisplay: maskPromoterCode(code), status: "ACTIVE", startsAt: now, expiresAt: input.expiresAt ?? null } });
    });
  }
  async archivePromoterReferralCode(input: Command) { await gate(this.db); validOperation(input); const code = await this.db.promoterReferralCode.findFirst({ where: { id: input.referralCodeId, ...(input.promoterAccountId ? { promoterAccountId: input.promoterAccountId } : {}), status: "ACTIVE" } }); if (!code) throw new PromoterError("PROMOTER_FORBIDDEN", "Only an active owned referral code may be archived."); return this.db.promoterReferralCode.update({ where: { id: code.id }, data: { status: "ARCHIVED", archivedAt: new Date() } }); }
  async resolvePromoterReferralCode(input: Command) {
    await gate(this.db);
    const now = new Date();
    const matches = await this.db.promoterReferralCode.findMany({
      where: {
        codeHmac: hmacPromoterCode(input.code), status: "ACTIVE",
        AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
      },
      include: { enrollment: { include: { programVersion: true } }, promoterAccount: true },
      take: 2,
    });
    // Historic databases may contain duplicate hashes from before serialized allocation.
    // Never attribute the acquisition or its earnings to an arbitrary first row.
    const code = matches.length === 1 ? matches[0] : null;
    const program = code?.enrollment?.programVersion;
    if (!code || code.enrollment.status !== "ACTIVE" || program?.status !== "ACTIVE" ||
        !program.startsAt || program.startsAt > now || (program.endsAt && program.endsAt <= now) ||
        code.promoterAccount.status !== "ACTIVE" || code.enrollment.promoterAccountId !== code.promoterAccountId) {
      throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Referral code is unavailable.");
    }
    return Object.freeze({ referralCodeId: code.id, enrollmentId: code.enrollmentId, enrollmentReference: code.enrollment.publicReference, programVersionId: code.enrollment.programVersionId, programVersionReference: program.publicReference, promoterAccountId: code.promoterAccountId, maskedDisplay: code.maskedDisplay });
  }
  async recordPromoterTouch(input: Command) { await gate(this.db); validOperation(input); const requestHash = input.requestHash ?? hash(input); const replay = await this.db.promoterTouch.findUnique({ where: { operationId: input.operationId } }); if (replay) { if (replay.requestHash !== requestHash) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Touch operation was already used with a different request."); return replay; } assertInternalDestination(input.destinationType, input.destinationReference); const code = await this.resolvePromoterReferralCode(input); if (code.programVersionId !== input.programVersionId) throw new PromoterError("PROMOTER_INVALID_COMMAND", "Referral code and program version do not match."); return this.db.promoterTouch.create({ data: { publicReference: ref("PTC"), promoterAccountId: code.promoterAccountId, enrollmentId: code.enrollmentId, programVersionId: input.programVersionId, referralCodeId: code.referralCodeId, touchType: input.touchType ?? "LINK_VISIT", validityStatus: "VALID", sessionFingerprint: input.sessionFingerprint ?? null, networkRiskFingerprint: input.networkRiskFingerprint ?? null, destinationType: input.destinationType, destinationReference: input.destinationReference ?? null, occurredAt: new Date(), operationId: input.operationId, requestHash, safeEvidence: { code: code.maskedDisplay } } }); }
  async createSignedReferralToken(input: Command) { await gate(this.db); assertInternalDestination(input.destinationType, input.destinationReference); return signPromoterReferralToken({ touchReference: input.touchReference, programVersionReference: input.programVersionReference, enrollmentReference: input.enrollmentReference, destinationType: input.destinationType }, input.ttlSeconds ?? 900); }
}

export const submitPromoterApplication = (service: PromoterLifecycleService, input: Command) => service.submitPromoterApplication(input);
export const reviewPromoterApplication = (service: PromoterLifecycleService, input: Command) => service.reviewPromoterApplication(input);
export const acceptPromoterAgreement = (service: PromoterLifecycleService, input: Command) => service.acceptPromoterAgreement(input);
export const activatePromoterAccount = (service: PromoterLifecycleService, input: Command) => service.activatePromoterAccount(input);
export const suspendPromoterAccount = (service: PromoterLifecycleService, input: Command) => service.suspendPromoterAccount(input);
export const terminatePromoterAccount = (service: PromoterLifecycleService, input: Command) => service.terminatePromoterAccount(input);
