import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { ModuleCommercialPolicySchema } from "@/lib/commercial/module-price-policy";
import { isActualProductionInstance } from "@/lib/promotions/production-lock";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import {
  bumpGlobalCommercePolicyRevision,
  bumpStoreCommerceReadinessRevision,
} from "@/lib/admin/commerce-readiness-revision";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { assertCommissionPlanTransition, needsIndependentCommissionReview } from "@/lib/commissions/commission-plan-state-machine";
import { assertCommissionProductionReady } from "@/lib/commissions/commission-production-readiness";
import { CommissionError } from "@/lib/commissions/errors";

type PlanRuleInput = Readonly<{
  ruleCode: string;
  allocationType: "PLATFORM_COMMISSION_REVENUE" | "BENEFICIARY_COMMISSION_PAYABLE";
  beneficiaryType: "PLATFORM" | "PROMOTER";
  calculationMethod: "PERCENTAGE_BPS" | "FIXED_AMOUNT";
  rateBasisPoints?: number;
  fixedAmount?: string;
  minimumAmount?: string;
  maximumAmount?: string;
  priority: number;
  isRequired?: boolean;
}>;

type PlanDraftInput = Readonly<{
  subjectType: "COURIER_ORDER" | "MARKETPLACE_STORE_ORDER";
  scopeKey: string;
  basisType: "ORDER_SUBTOTAL" | "ORDER_TOTAL";
  effectiveFrom: string;
  effectiveUntil?: string | null;
  calculationVersion: string;
  rules: readonly PlanRuleInput[];
}>;

const MONEY = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;
const ref = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").toUpperCase()}`;

function date(value: string, field: string): Date {
  const parsed = new Date(value);
  if (!value || Number.isNaN(parsed.valueOf())) throw new CommissionError("COMMISSION_INVALID_PLAN", `${field} must be an ISO timestamp.`);
  return parsed;
}

function decimal(value: string | undefined, field: string): Prisma.Decimal | null {
  if (value === undefined) return null;
  if (!MONEY.test(value)) throw new CommissionError("COMMISSION_INVALID_RULE", `${field} must be an exact non-negative money string.`);
  return new Prisma.Decimal(value);
}

function normalizedRules(rules: readonly PlanRuleInput[]) {
  if (rules.length === 0) throw new CommissionError("COMMISSION_INVALID_PLAN", "A commission plan requires at least one rule.");
  const codes = new Set<string>(); const priorities = new Set<number>(); let bpsTotal = 0;
  const normalized = rules.map((rule) => {
    const ruleCode = rule.ruleCode.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(ruleCode) || codes.has(ruleCode) || !Number.isInteger(rule.priority) || priorities.has(rule.priority)) {
      throw new CommissionError("COMMISSION_INVALID_RULE", "Commission rule codes and priorities must be unique and deterministic.");
    }
    codes.add(ruleCode); priorities.add(rule.priority);
    const fixedAmount = decimal(rule.fixedAmount, "fixedAmount"); const minimumAmount = decimal(rule.minimumAmount, "minimumAmount"); const maximumAmount = decimal(rule.maximumAmount, "maximumAmount");
    if (minimumAmount?.lessThan(0) || maximumAmount?.lessThan(0) || (minimumAmount && maximumAmount && minimumAmount.greaterThan(maximumAmount))) throw new CommissionError("COMMISSION_INVALID_RULE", "Commission rule limits are invalid.");
    if ((rule.allocationType === "PLATFORM_COMMISSION_REVENUE") !== (rule.beneficiaryType === "PLATFORM")) throw new CommissionError("COMMISSION_INVALID_RULE", "Commission allocation and beneficiary semantics do not match.");
    if (rule.calculationMethod === "PERCENTAGE_BPS") {
      if (!Number.isInteger(rule.rateBasisPoints) || rule.rateBasisPoints! < 0 || rule.rateBasisPoints! > 10_000 || fixedAmount) throw new CommissionError("COMMISSION_INVALID_RULE", "Percentage commission rules require 0–10000 integer basis points only.");
      bpsTotal += rule.rateBasisPoints!;
    } else if (!fixedAmount || rule.rateBasisPoints !== undefined) {
      throw new CommissionError("COMMISSION_INVALID_RULE", "Fixed commission rules require exactly one fixed amount.");
    }
    return { publicReference: ref("CR"), ruleCode, allocationType: rule.allocationType, beneficiaryType: rule.beneficiaryType, calculationMethod: rule.calculationMethod, rateBasisPoints: rule.calculationMethod === "PERCENTAGE_BPS" ? rule.rateBasisPoints! : null, fixedAmount, minimumAmount, maximumAmount, priority: rule.priority, isRequired: rule.isRequired === true };
  }).sort((left, right) => left.priority - right.priority);
  if (bpsTotal > 10_000) throw new CommissionError("COMMISSION_INVALID_RULE", "Total percentage rates may not exceed 10000 basis points.");
  return normalized;
}

/** Commercial store terms are a single 8–10% merchandise-subtotal rate.
 * Historical posted settlements are not repriced by a new agreement. */
export function assertNegotiatedStoreCommission(input: Pick<PlanDraftInput, "subjectType" | "basisType" | "rules">) {
  if (input.subjectType !== "MARKETPLACE_STORE_ORDER") return;
  const rule = input.rules[0];
  if (input.basisType !== "ORDER_SUBTOTAL" || input.rules.length !== 1 ||
      !rule || rule.beneficiaryType !== "PLATFORM" || rule.allocationType !== "PLATFORM_COMMISSION_REVENUE" ||
      rule.calculationMethod !== "PERCENTAGE_BPS" || !Number.isInteger(rule.rateBasisPoints) ||
      rule.rateBasisPoints! < 800 || rule.rateBasisPoints! > 1000 ||
      rule.fixedAmount !== undefined || rule.minimumAmount !== undefined || rule.maximumAmount !== undefined) {
    throw new CommissionError("COMMISSION_INVALID_PLAN", "Marketplace commission must be a single store-specific 8–10% seller-subtotal rate, excluding delivery fees, without fixed amounts or limits.");
  }
}

function normalizedDraft(input: PlanDraftInput) {
  if (isActualProductionInstance()) assertNegotiatedStoreCommission(input);
  const promoterScope = input.subjectType === "COURIER_ORDER" && /^PROMOTER:[A-Z0-9_-]{3,48}$/.test(input.scopeKey);
  if (promoterScope && input.rules.some(rule => rule.beneficiaryType !== "PROMOTER" || rule.allocationType !== "BENEFICIARY_COMMISSION_PAYABLE")) throw new CommissionError("COMMISSION_INVALID_PLAN", "A dedicated KT50 plan must contain only promoter reward rules.");
  const validScope = promoterScope || (input.subjectType === "COURIER_ORDER"
    ? (input.scopeKey === "GLOBAL:COURIER_ORDER" || input.scopeKey === "QA:COURIER_ORDER")
    : input.subjectType === "MARKETPLACE_STORE_ORDER" && /^STORE:c[a-z0-9]{20,40}$/i.test(input.scopeKey));
  if (!validScope || !input.calculationVersion.trim()) throw new CommissionError("COMMISSION_INVALID_PLAN", "Choose the canonical courier scope, QA courier scope, or a specific marketplace store.");
  if (input.subjectType === "MARKETPLACE_STORE_ORDER" && (input.basisType !== "ORDER_SUBTOTAL" || input.rules.some((rule) => rule.beneficiaryType !== "PLATFORM"))) throw new CommissionError("COMMISSION_INVALID_PLAN", "Store settlement requires seller subtotal and platform commission rules, excluding delivery fees.");
  const effectiveFrom = date(input.effectiveFrom, "effectiveFrom"); const effectiveUntil = input.effectiveUntil ? date(input.effectiveUntil, "effectiveUntil") : null;
  if (effectiveUntil && effectiveUntil <= effectiveFrom) throw new CommissionError("COMMISSION_INVALID_PLAN", "effectiveUntil must be after effectiveFrom.");
  return { ...input, effectiveFrom, effectiveUntil, calculationVersion: input.calculationVersion.trim(), rules: normalizedRules(input.rules) };
}

const planInclude = { rules: { orderBy: { priority: "asc" as const } }, createdBy: { select: { id: true, name: true, email: true } }, submittedBy: { select: { id: true, name: true, email: true } }, approvedBy: { select: { id: true, name: true, email: true } } } satisfies Prisma.CommissionPlanInclude;

export type CommissionPlanDraftCommand = PlanDraftInput & Readonly<{
  actorUserId: string; operationId: string; moduleSource?: { id: string; updatedAt: string };
}>;

/** Reuses canonical validation when an audited initializer already owns the transaction. */
export async function createCommissionPlanDraftInTransaction(tx: Prisma.TransactionClient, input: CommissionPlanDraftCommand) {
  const draft = normalizedDraft(input);
  let source = null;
  if (input.moduleSource) {
    if (draft.subjectType !== "MARKETPLACE_STORE_ORDER") throw new CommissionError("COMMISSION_INVALID_PLAN", "Only marketplace seller agreements can use module rates.");
    assertNegotiatedStoreCommission(input);
    const record = await tx.businessModule.findFirst({
      where: {
        id: input.moduleSource.id, archivedAt: null, enabled: true, publicEnabled: true,
        kind: { in: ["HYBRID", "MARKETPLACE"] },
      },
      select: { code: true, updatedAt: true, commercialPolicy: true },
    });
    const bps = ModuleCommercialPolicySchema.safeParse(record?.commercialPolicy).data?.sellerCommissionBps;
    if (!record || record.updatedAt.toISOString() !== input.moduleSource.updatedAt || !bps || bps !== draft.rules[0].rateBasisPoints) {
      throw new CommissionError("COMMISSION_INVALID_PLAN", "The selected module rate is unavailable or changed. Refresh the commission plans page and review the rate.");
    }
    source = { moduleId: input.moduleSource.id, moduleCode: record.code, moduleUpdatedAt: input.moduleSource.updatedAt, rateBasisPoints: bps };
  }
  if (draft.subjectType === "MARKETPLACE_STORE_ORDER") {
    const store = await tx.store.findUnique({ where: { id: draft.scopeKey.slice("STORE:".length) }, select: { id: true, status: true } });
    if (!store || !["PENDING", "ACTIVE"].includes(store.status)) throw new CommissionError("COMMISSION_INVALID_PLAN", "The commission scope must identify a pending or active marketplace store.");
  }
  const latest = await tx.commissionPlan.aggregate({ where: { subjectType: draft.subjectType, scopeKey: draft.scopeKey, currency: "ZAR" }, _max: { versionNumber: true } });
  const created = await tx.commissionPlan.create({ data: { publicReference: ref("CP"), subjectType: draft.subjectType, scopeKey: draft.scopeKey, currency: "ZAR", versionNumber: (latest._max.versionNumber ?? 0) + 1, status: "DRAFT", basisType: draft.basisType, effectiveFrom: draft.effectiveFrom, effectiveUntil: draft.effectiveUntil, createdByUserId: input.actorUserId, calculationVersion: draft.calculationVersion, rules: { create: draft.rules }, statusHistory: { create: { fromStatus: null, toStatus: "DRAFT", actorUserId: input.actorUserId, operationId: input.operationId, reasonCode: "PLAN_CREATED" } } }, include: planInclude });
  if (source) await tx.adminActivityLog.create({ data: {
    actorUserId: input.actorUserId, action: "CREATE", entityType: "CommissionPlan", entityId: created.id,
    message: "Seller agreement drafted from the selected business module rate.",
    metadata: { ...source, scopeKey: draft.scopeKey, operationId: input.operationId },
  } });
  return created;
}

export async function createCommissionPlan(input: CommissionPlanDraftCommand & { activate?: boolean }) {
  return prisma.$transaction(async tx => {
    if (input.activate) {
      assertNegotiatedStoreCommission(input);
      const replay = await tx.commissionPlanStatusHistory.findFirst({
        where: { actorUserId: input.actorUserId, operationId: input.operationId, toStatus: "DRAFT" },
        select: { planId: true },
      });
      if (replay) throw new CommissionError("COMMISSION_IDEMPOTENCY_CONFLICT", "This request has already been saved.");
    }
    const plan = await createCommissionPlanDraftInTransaction(tx, input);
    return input.activate
      ? transitionPlanInTransaction(tx, plan.id, input.actorUserId, randomUUID(), "ACTIVE", { approveVersion: plan.version })
      : plan;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function updateDraftCommissionPlan(planId: string, input: PlanDraftInput & Readonly<{ actorUserId: string; expectedVersion: number; activate?: boolean; operationId?: string }>) {
  if (input.activate) assertNegotiatedStoreCommission(input);
  const draft = normalizedDraft(input);
  return prisma.$transaction(async (tx) => {
    const plan = await tx.commissionPlan.findUnique({ where: { id: planId }, include: { rules: true } });
    if (!plan) throw new CommissionError("COMMISSION_PLAN_NOT_FOUND", "Commission plan was not found.");
    if (plan.subjectType !== draft.subjectType || plan.scopeKey !== draft.scopeKey) throw new CommissionError("COMMISSION_INVALID_PLAN", "A plan's subject and store scope cannot be changed. Create a separate draft.");
    if (plan.status !== "DRAFT") throw new CommissionError("COMMISSION_INVALID_STATE", "Only draft commission plans can be changed.");
    if (plan.version !== input.expectedVersion) throw new CommissionError("COMMISSION_IDEMPOTENCY_CONFLICT", "Commission plan changed. Refresh before editing.");
    // A correction must neither remove a protected rule nor introduce one
    // under another author's name. Retain the original maker and log the editor.
    if (plan.createdByUserId !== input.actorUserId &&
        (needsIndependentCommissionReview(plan) || needsIndependentCommissionReview(draft) ||
         !await isActiveSuperAdmin(tx, input.actorUserId))) {
      throw new CommissionError("COMMISSION_INVALID_STATE", "Only the maker or an eligible Super Admin can edit this draft.");
    }
    await tx.commissionRule.deleteMany({ where: { planId } });
    const updated = await tx.commissionPlan.update({ where: { id: planId, version: input.expectedVersion }, data: { basisType: draft.basisType, effectiveFrom: draft.effectiveFrom, effectiveUntil: draft.effectiveUntil, calculationVersion: draft.calculationVersion, version: { increment: 1 }, rules: { create: draft.rules } }, include: planInclude });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "UPDATE", entityType: "CommissionPlan", entityId: planId, message: "Commission draft rules updated", metadata: { priorVersion: plan.version, version: updated.version, priorRuleCodes: plan.rules.map((r) => r.ruleCode), ruleCodes: draft.rules.map((r) => r.ruleCode) } } });
    return input.activate
      ? transitionPlanInTransaction(tx, planId, input.actorUserId, input.operationId ?? randomUUID(), "ACTIVE", { approveVersion: updated.version })
      : updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

type PlanAction = "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "ACTIVE" | "RETIRED";
type TransitionOptions = Readonly<{ allowTestOnlyBypass?: boolean; approveVersion?: number }>;

function transitionPlan(planId: string, actorUserId: string, operationId: string, to: PlanAction, options?: TransitionOptions) {
  return prisma.$transaction(tx => transitionPlanInTransaction(tx, planId, actorUserId, operationId, to, options),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

async function transitionPlanInTransaction(tx: Prisma.TransactionClient, planId: string, actorUserId: string, operationId: string, to: PlanAction, options?: TransitionOptions) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(operationId)) throw new CommissionError("COMMISSION_INVALID_COMMAND", "A valid commission plan operation ID is required.");
    const prior = await tx.commissionPlanStatusHistory.findUnique({ where: { planId_operationId: { planId, operationId } } });
    if (prior) {
      if (prior.toStatus !== to || prior.actorUserId !== actorUserId) throw new CommissionError("COMMISSION_IDEMPOTENCY_CONFLICT", "The operation ID is associated with a different commission plan transition.");
      const receipt = await tx.commissionPlan.findUnique({ where: { id: planId }, include: planInclude });
      if (receipt) return receipt;
    }
    let plan = await tx.commissionPlan.findUnique({ where: { id: planId }, include: { rules: { orderBy: { priority: "asc" } } } });
    if (!plan) throw new CommissionError("COMMISSION_PLAN_NOT_FOUND", "Commission plan was not found.");
    // A stale dashboard must not activate a spent window and invalidate a
    // working store certification. Replays above, rejection and retirement
    // remain available after expiry.
    if (plan.effectiveUntil &&
        plan.effectiveUntil.getTime() <= Date.now() && (to === "UNDER_REVIEW" || to === "APPROVED" || to === "ACTIVE")) {
      throw new CommissionError("COMMISSION_PLAN_EXPIRED", "This commission agreement has ended.");
    }
    const requiresSeparateReview = needsIndependentCommissionReview(plan);
    // One owner decision, all three history entries, one commit. The active
    // agreement and the draft both survive unchanged if any check fails.
    if (options?.approveVersion !== undefined) {
      if (requiresSeparateReview || to !== "ACTIVE" || !await isActiveSuperAdmin(tx, actorUserId)) {
        throw new CommissionError("COMMISSION_MAKER_CHECKER_REQUIRED", "Only a Super Admin can sign and activate together.");
      }
      if (plan.version !== options.approveVersion || !["DRAFT", "UNDER_REVIEW"].includes(plan.status)) {
        throw new CommissionError("COMMISSION_INVALID_STATE", "Reload the current plan before approving it.");
      }
      const now = new Date();
      for (const next of ["UNDER_REVIEW", "APPROVED"] as const) {
        if (plan.status === next) continue;
        assertCommissionPlanTransition(plan.status, next);
        plan = await tx.commissionPlan.update({
          where: { id: plan.id, version: plan.version },
          data: {
            status: next, version: { increment: 1 },
            ...(next === "UNDER_REVIEW"
              ? { submittedByUserId: actorUserId, submittedAt: now }
              : { approvedByUserId: actorUserId, approvedAt: now, ownerApproved: plan.createdByUserId === actorUserId }),
            statusHistory: { create: {
              fromStatus: plan.status, toStatus: next, actorUserId,
              operationId: crypto.randomUUID(), reasonCode: `PLAN_${next}`,
            } },
          },
          include: { rules: { orderBy: { priority: "asc" } } },
        });
      }
    }
    assertCommissionPlanTransition(plan.status, to);
    if (to === "UNDER_REVIEW" || to === "APPROVED" || to === "ACTIVE") normalizedDraft({ subjectType: plan.subjectType, scopeKey: plan.scopeKey, basisType: plan.basisType, calculationVersion: plan.calculationVersion, effectiveFrom: plan.effectiveFrom.toISOString(), effectiveUntil: plan.effectiveUntil?.toISOString(), rules: plan.rules.map((rule) => ({ ...rule, fixedAmount: rule.fixedAmount?.toFixed(2), minimumAmount: rule.minimumAmount?.toFixed(2), maximumAmount: rule.maximumAmount?.toFixed(2), rateBasisPoints: rule.rateBasisPoints ?? undefined })) });
    const ownerApproved = to === "APPROVED" && plan.createdByUserId === actorUserId;
    if (ownerApproved && (requiresSeparateReview || !await isActiveSuperAdmin(tx, actorUserId))) throw new CommissionError("COMMISSION_MAKER_CHECKER_REQUIRED", "The plan creator cannot approve the same policy version.");
    if (to === "ACTIVE") {
      assertCommissionProductionReady(options);
      if (plan.subjectType === "MARKETPLACE_STORE_ORDER") {
        const store = await tx.store.findUnique({ where: { id: plan.scopeKey.slice("STORE:".length) }, select: { status: true } });
        if (!store || !["PENDING", "ACTIVE"].includes(store.status)) throw new CommissionError("COMMISSION_INVALID_PLAN", "Store settlement policy requires a pending or active canonical store.");
      }
      if (!plan.approvedByUserId || !hasPolicyApproval(plan.createdByUserId, plan.approvedByUserId, plan.ownerApproved) || plan.rules.length === 0) throw new CommissionError("COMMISSION_MAKER_CHECKER_REQUIRED", "Activation requires an approved plan with rules.");
      const overlap = await tx.commissionPlan.findFirst({ where: { id: { not: plan.id }, subjectType: plan.subjectType, scopeKey: plan.scopeKey, currency: plan.currency, status: "ACTIVE", effectiveFrom: { lt: plan.effectiveUntil ?? new Date("9999-12-31T00:00:00.000Z") }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: plan.effectiveFrom } }] }, select: { id: true } });
      if (overlap) throw new CommissionError("COMMISSION_POLICY_OVERLAP", "An active commission policy already covers this effective period.");
    }
    const now = new Date();
    const updatedPlan = await tx.commissionPlan.update({ where: { id: plan.id }, data: { status: to, version: { increment: 1 }, ...(to === "UNDER_REVIEW" ? { submittedByUserId: actorUserId, submittedAt: now } : {}), ...(to === "APPROVED" ? { approvedByUserId: actorUserId, approvedAt: now, ownerApproved } : {}), ...(to === "ACTIVE" ? { activatedAt: now } : {}), ...(to === "RETIRED" ? { retiredByUserId: actorUserId, retiredAt: now } : {}), statusHistory: { create: { fromStatus: plan.status, toStatus: to, actorUserId, operationId, reasonCode: `PLAN_${to}` } } }, include: planInclude });
    if (to === "ACTIVE" || to === "RETIRED") {
      if (plan.subjectType === "MARKETPLACE_STORE_ORDER" && plan.scopeKey.startsWith("STORE:")) {
        const storeId = plan.scopeKey.slice("STORE:".length);
        await bumpStoreCommerceReadinessRevision(tx, storeId);
        await rebuildStorefrontStoreDocument(storeId, tx);
      } else if (plan.subjectType === "COURIER_ORDER" && !plan.scopeKey.startsWith("PROMOTER:")) {
        await bumpGlobalCommercePolicyRevision(tx, {
          actorUserId,
          reason: `COMMISSION_PLAN_${to}:${plan.publicReference}`,
        });
      }
    }
    return updatedPlan;
}

export const submitCommissionPlan = (planId: string, actorUserId: string, operationId: string) => transitionPlan(planId, actorUserId, operationId, "UNDER_REVIEW");
export const approveCommissionPlan = (planId: string, actorUserId: string, operationId: string) => transitionPlan(planId, actorUserId, operationId, "APPROVED");
export const rejectCommissionPlan = (planId: string, actorUserId: string, operationId: string) => transitionPlan(planId, actorUserId, operationId, "REJECTED");
export const activateCommissionPlan = (planId: string, actorUserId: string, operationId: string, options?: Readonly<{ allowTestOnlyBypass?: boolean; approveVersion?: number }>) => transitionPlan(planId, actorUserId, operationId, "ACTIVE", options);
export const retireCommissionPlan = (planId: string, actorUserId: string, operationId: string) => transitionPlan(planId, actorUserId, operationId, "RETIRED");
