import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { createPromoterQualificationAuthorities } from "./qualification-authorities";
import { historicalAncestors } from "./historical-team";
import { supplementalRewardKey, validateSupplementalRewards, isRecurringTeamRule, type SupplementalRewardRule } from "./supplemental-reward-policy";
import type { SupplementalCandidate } from "./supplemental-reward-candidates";

const activityType = z.enum(["COURIER_CUSTOMER", "MARKETPLACE_CUSTOMER", "COURIER_DRIVER", "MARKETPLACE_STORE"]);
export type ActivityInput = { type: z.infer<typeof activityType>; id: string };
const proofSchema = z.object({ type: activityType, id: z.string().min(1), paymentId: z.string().min(1), ledgerJournalId: z.string().min(1), completedAt: z.string().datetime(), amount: z.string().regex(/^\d+\.\d{2}$/) }).strict();
export type ActivityProof = z.infer<typeof proofSchema>;
type Source = Pick<Prisma.PromoterQualificationGetPayload<object>, "id" | "programVersionId" | "status" | "qualifiedAt" | "paymentId" | "courierOrderId" | "marketplaceOrderId" | "marketplaceStoreOrderId"> & { attribution: Pick<Prisma.PromoterAttributionGetPayload<object>, "promoterAccountId" | "customerUserId" | "businessAccountId" | "driverProfileId" | "storeId" | "status" | "attributedAt"> };

function activityKind(input: ActivityInput) {
  return input.type === "COURIER_DRIVER" ? "DELIVERY_COMMISSION" as const : input.type === "MARKETPLACE_STORE" ? null : "CUSTOMER_SPENDING_COMMISSION" as const;
}
async function proof(tx: Prisma.TransactionClient, q: Source, input: ActivityInput): Promise<ActivityProof | null> {
  if (q.status !== "RELEASED" || !q.qualifiedAt || q.attribution.status !== "QUALIFIED") return null;
  const authority = createPromoterQualificationAuthorities(tx);
  const a = q.attribution;
  const canonical = input.type === "COURIER_DRIVER" && a.driverProfileId ? await authority.driverDelivery(input.id, a.driverProfileId)
    : input.type === "MARKETPLACE_STORE" && a.storeId ? await authority.storeSettlement(input.id, a.storeId)
    : input.type !== "COURIER_DRIVER" && input.type !== "MARKETPLACE_STORE" && a.businessAccountId ? await authority.businessOrder(input.id, a.businessAccountId, input.type === "COURIER_CUSTOMER" ? "COURIER" : "MARKETPLACE")
    : a.customerUserId && input.type === "COURIER_CUSTOMER" ? await authority.courierOrder(input.id, a.customerUserId)
    : a.customerUserId && input.type === "MARKETPLACE_CUSTOMER" ? await authority.marketplaceOrder(input.id, a.customerUserId) : null;
  if (!canonical?.ledgerJournalId || canonical.id !== input.id || !canonical.completedAt || canonical.paymentId === q.paymentId || canonical.completedAt <= q.qualifiedAt || canonical.completedAt > new Date()) return null;
  return { ...input, paymentId: canonical.paymentId, ledgerJournalId: canonical.ledgerJournalId, amount: canonical.amount.toFixed(2), completedAt: canonical.completedAt.toISOString() };
}

/** Repeat commissions never create a new acquisition qualification, touch,
 * referred person, or referral award. Only the actual linked sale can fund it. */
export async function resolveRecurringCandidates(tx: Prisma.TransactionClient, q: Source, input: ActivityInput, now = new Date()): Promise<SupplementalCandidate[]> {
  const result: SupplementalCandidate[] = [];
  if (!q.qualifiedAt || q.status !== "RELEASED") return result;
  const version = await tx.promoterProgramVersion.findUnique({ where: { id: q.programVersionId }, include: { rankDefinitions: true } });
  if (!version?.approvedAt || !version.approvedByUserId || version.approvedByUserId === version.draftedByUserId || !version.activatedAt) return result;
  const config = validateSupplementalRewards(version, version.rankDefinitions, version.qualifyingEventType);
  const kind = activityKind(input);
  const rules = (config.bonusRules?.rewards ?? []).filter(rule => rule.trigger === kind);
  const teamRules = (config.teamRules?.rewards ?? []).filter(isRecurringTeamRule);
  if (!rules.length && !teamRules.length) return result;
  const activity = await proof(tx, q, input);
  if (!activity) return result;
  const completedAt = new Date(activity.completedAt);
  if (completedAt < version.startsAt || completedAt < version.activatedAt || (version.endsAt && completedAt >= version.endsAt) || (version.endedAt && completedAt >= version.endedAt) || (version.pausedAt && completedAt >= version.pausedAt)) return result;
  const periodKey = activity.completedAt.slice(0, 7);
  if (periodKey >= now.toISOString().slice(0, 7)) return result;
  const rankOrder = (code: string) => version.rankDefinitions.find(rank => rank.code === code)?.rankOrder ?? Infinity;
  const add = async (accountId: string, options: readonly SupplementalRewardRule[], rewardKind: SupplementalCandidate["kind"], edgeIds: string[]) => {
    const enrollment = await tx.promoterEnrollment.findUnique({ where: { promoterAccountId_programVersionId: { promoterAccountId: accountId, programVersionId: version.id } } });
    if (!enrollment || enrollment.status !== "ACTIVE" || enrollment.enrolledAt > completedAt) return;
    const evaluation = await tx.promoterQualificationEvaluation.findUnique({ where: { promoterAccountId_programVersionId_periodKey: { promoterAccountId: accountId, programVersionId: version.id, periodKey } }, include: { rankDefinition: true } });
    if (!evaluation?.qualified || evaluation.status !== "COMPLETED" || !evaluation.rankDefinition || evaluation.rankDefinition.programVersionId !== version.id) return;
    const rule = [...options].sort((a,b) => rankOrder(b.requiredRankCode) - rankOrder(a.requiredRankCode)).find(rule => rankOrder(rule.requiredRankCode) <= evaluation.rankDefinition!.rankOrder && "activityWindowDays" in rule && rule.activityWindowDays !== undefined && completedAt.getTime() <= q.qualifiedAt!.getTime() + rule.activityWindowDays * 86_400_000);
    if (!rule) return;
    const key = createHash("sha256").update(supplementalRewardKey(version.id, accountId, rule.code, "ACTIVITY:" + input.type + ":" + input.id)).digest("hex");
    result.push({ key, accountId, kind: rewardKind, activity, rule, periodKey, evaluationId: evaluation.id, edgeIds });
  };
  if (kind && rules.length) await add(q.attribution.promoterAccountId, rules, kind, []);
  const depth = Math.max(0, ...teamRules.map(rule => rule.depth));
  for (const ancestor of await historicalAncestors(tx, version.id, q.attribution.promoterAccountId, completedAt, depth)) {
    const options = teamRules.filter(rule => rule.depth === ancestor.depth);
    if (options.length) await add(ancestor.accountId, options, "TEAM", ancestor.edgeIds);
  }
  return result;
}

/** Recheck the frozen repeat transaction rather than allowing the original
 * first acquisition receipt to authorize a later sale's payout. */
export async function recurringCommissionValidity(tx: Prisma.TransactionClient, q: Source, rewardEvidence: unknown): Promise<"VALID" | "BLOCKED" | "INVALID"> {
  const recorded = proofSchema.safeParse(rewardEvidence && typeof rewardEvidence === "object" && "activity" in rewardEvidence ? rewardEvidence.activity : null);
  if (!recorded.success) return "BLOCKED";
  const activity = recorded.data;
  const payment = await tx.payment.findUnique({ where: { id: activity.paymentId }, select: { totalRefundedAmount: true, totalRefundReservedAmount: true, disputes: { select: { status: true } } } });
  if (payment?.totalRefundedAmount.gt(0) || payment?.disputes.some(x => x.status === "LOST")) return "INVALID";
  if (!payment || payment.totalRefundReservedAmount.gt(0)) return "BLOCKED";
  const verified = await proof(tx, q, { type: activity.type, id: activity.id });
  return verified && verified.paymentId === activity.paymentId && verified.ledgerJournalId === activity.ledgerJournalId && verified.completedAt === activity.completedAt && verified.amount === activity.amount ? "VALID" : "BLOCKED";
}

export function requiresRecurringProof(rewardKind: string, evidence: unknown) {
  return rewardKind === "DELIVERY_COMMISSION" || rewardKind === "CUSTOMER_SPENDING_COMMISSION" || Boolean(evidence && typeof evidence === "object" && ("activity" in evidence || ("rule" in evidence && evidence.rule && typeof evidence.rule === "object" && "activityScope" in evidence.rule && evidence.rule.activityScope === "RECURRING")));
}
export function recurringSource(activity: ActivityProof) {
  return { courierOrderId: activity.type === "COURIER_CUSTOMER" || activity.type === "COURIER_DRIVER" ? activity.id : null, marketplaceOrderId: activity.type === "MARKETPLACE_CUSTOMER" ? activity.id : null, marketplaceStoreOrderId: activity.type === "MARKETPLACE_STORE" ? activity.id : null, paymentId: activity.paymentId };
}

/** Bounded per-acquisition cursors are independent across parcel and shop.
 * A retry or an originally unsettled order is revisited on the next cycle. */
export async function discoverRecurringActivity(tx: Prisma.TransactionClient, q: Source): Promise<ActivityInput[]> {
  const result: ActivityInput[] = [];
  if (q.status !== "RELEASED" || !q.qualifiedAt || q.attribution.status !== "QUALIFIED") return result;
  const version = await tx.promoterProgramVersion.findUnique({ where: { id: q.programVersionId }, include: { rankDefinitions: true } });
  if (!version) return result;
  const config = validateSupplementalRewards(version, version.rankDefinitions, version.qualifyingEventType);
  const rules = (config.bonusRules?.rewards ?? []).filter(rule => "activityWindowDays" in rule);
  const teamRules = (config.teamRules?.rewards ?? []).filter(isRecurringTeamRule);
  if (!rules.length && !teamRules.length) return result;
  const days = Math.max(...rules.map(rule => "activityWindowDays" in rule ? rule.activityWindowDays : 0), ...teamRules.map(rule => rule.activityWindowDays ?? 0));
  const until = new Date(Math.min(q.qualifiedAt.getTime() + days * 86_400_000, version.endsAt?.getTime() ?? Infinity, version.endedAt?.getTime() ?? Infinity, version.pausedAt?.getTime() ?? Infinity));
  const a = q.attribution;
  const customerId = a.customerUserId ?? (a.businessAccountId ? (await tx.customerProfile.findUnique({ where: { id: a.businessAccountId }, select: { userId: true } }))?.userId : null);
  const types: ActivityInput["type"][] = [];
  if (customerId && (teamRules.length || rules.some(rule => rule.trigger === "CUSTOMER_SPENDING_COMMISSION"))) types.push("COURIER_CUSTOMER", "MARKETPLACE_CUSTOMER");
  if (a.driverProfileId && (teamRules.length || rules.some(rule => rule.trigger === "DELIVERY_COMMISSION"))) types.push("COURIER_DRIVER");
  if (a.storeId && teamRules.length) types.push("MARKETPLACE_STORE");
  for (const type of types) {
    const key = "kt50_repeat:" + q.id + ":" + type;
    const row = await tx.systemSetting.findUnique({ where: { key }, select: { value: true } });
    const cursor = typeof row?.value === "string" ? row.value : "";
    const ids = type === "COURIER_DRIVER" ? (await tx.driverEarning.findMany({ where: { driverId: a.driverProfileId!, isQaAcceptance: false, serviceCompletedAt: { gt: q.qualifiedAt, lte: until }, ...(cursor ? { orderId: { gt: cursor } } : {}) }, distinct: ["orderId"], orderBy: { orderId: "asc" }, take: 25, select: { orderId: true } })).map(x => x.orderId)
      : type === "MARKETPLACE_STORE" ? (await tx.marketplaceSettlementSnapshot.findMany({ where: { marketplaceStoreOrder: { storeId: a.storeId! }, status: "COMPLETED", settledAt: { gt: q.qualifiedAt, lte: until }, ...(cursor ? { marketplaceStoreOrderId: { gt: cursor } } : {}) }, distinct: ["marketplaceStoreOrderId"], orderBy: { marketplaceStoreOrderId: "asc" }, take: 25, select: { marketplaceStoreOrderId: true } })).map(x => x.marketplaceStoreOrderId)
      : type === "COURIER_CUSTOMER" ? (await tx.order.findMany({ where: { customerId: customerId!, isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] }, createdAt: { gte: a.attributedAt, lte: until }, ...(cursor ? { id: { gt: cursor } } : {}) }, orderBy: { id: "asc" }, take: 25, select: { id: true } })).map(x => x.id)
      : (await tx.marketplaceOrder.findMany({ where: { customerUserId: customerId!, isQaAcceptance: false, status: "CONFIRMED", createdAt: { gte: a.attributedAt, lte: until }, ...(cursor ? { id: { gt: cursor } } : {}) }, orderBy: { id: "asc" }, take: 25, select: { id: true } })).map(x => x.id);
    result.push(...ids.map(id => ({ type, id })));
    const next = ids.length === 25 ? ids.at(-1)! : "";
    await tx.systemSetting.upsert({ where: { key }, create: { key, value: next, type: "STRING", label: "KT50 repeat sale discovery cursor" }, update: { value: next } });
  }
  return result;
}
