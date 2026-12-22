import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { canStartSubscriptionCheckout } from "./production-lock";
import { SubscriptionError } from "./errors";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = (message: string) => new SubscriptionError("SUBSCRIPTION_CONTRACT_CONFLICT", message);
const unavailable = () => new SubscriptionError("SUBSCRIPTION_ACCESS_DENIED", "Membership is unavailable to this payer.");
const planInclude = { benefits: { orderBy: { publicReference: "asc" as const } } } satisfies Prisma.SubscriptionPlanVersionInclude;
type Plan = Prisma.SubscriptionPlanVersionGetPayload<{ include: typeof planInclude }>;
type Scope = { contractReference: string; actorUserId: string; subjectType: "CUSTOMER" | "STORE" };
type Schedule = { operationId: string; expectedVersion: number; targetPlanReference: string; fingerprint: string; acknowledged: true };
type Contract = Prisma.SubscriptionContractGetPayload<{ include: { paymentAuthority: true; planVersion: true } }>;

function terms(plan: Plan) {
  const tax = plan.includedTaxAmount ?? new Prisma.Decimal(0);
  if (plan.priceAmount.lte(0) || tax.lt(0) || tax.gt(plan.priceAmount) || plan.currency !== "ZAR" || plan.billingInterval !== "MONTH" || plan.billingIntervalCount !== 1 || plan.contractTermType !== "ROLLING_MONTH_TO_MONTH") throw conflict("The replacement plan has unsupported billing terms.");
  return {
    plan: { reference: plan.publicReference, displayName: plan.displayName, description: plan.fullDescription, priceAmount: plan.priceAmount.toFixed(2), currency: "ZAR", taxTreatment: plan.taxTreatment, includedTaxAmount: plan.includedTaxAmount?.toFixed(2) ?? null, billingInterval: plan.billingInterval, billingIntervalCount: plan.billingIntervalCount, contractTermType: plan.contractTermType },
    benefits: plan.benefits.map(b => ({ publicReference: b.publicReference, benefitType: b.benefitType, valueType: b.valueType, amount: b.amount?.toFixed(2) ?? null, quantity: b.quantity, usageCap: b.usageCap, period: b.period, permittedConsumingPhase: b.permittedConsumingPhase, stackingPolicy: b.stackingPolicy, reversalPolicy: b.reversalPolicy, sourceVersion: b.sourceVersion })),
    policies: { cancellation: plan.cancellationPolicyVersion, renewal: plan.renewalPolicyVersion, dunning: plan.dunningPolicyVersion, entitlement: plan.entitlementPolicyVersion, legal: plan.legalDocumentVersion },
    total: plan.priceAmount.toFixed(2), taxAmount: tax.toFixed(2), subtotal: plan.priceAmount.minus(tax).toFixed(2),
  };
}
const fingerprint = (contractId: string, plan: Plan, at: Date) => hash([contractId, plan.id, at.toISOString(), terms(plan)]);
function samePolicies(c: Contract["planVersion"], p: Plan) {
  return c.cancellationPolicyVersion === p.cancellationPolicyVersion && c.renewalPolicyVersion === p.renewalPolicyVersion && c.dunningPolicyVersion === p.dunningPolicyVersion && c.entitlementPolicyVersion === p.entitlementPolicyVersion && c.legalDocumentVersion === p.legalDocumentVersion;
}
async function owned(tx: Prisma.TransactionClient, scope: Scope) {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionContract" WHERE "publicReference" = ${scope.contractReference} FOR UPDATE`);
  const c = await tx.subscriptionContract.findUnique({ where: { publicReference: scope.contractReference }, include: { paymentAuthority: true, planVersion: true } });
  if (!c || c.subjectType !== scope.subjectType || c.payerUserId !== scope.actorUserId) throw unavailable();
  if (c.subjectType === "CUSTOMER") {
    if (c.customerUserId !== scope.actorUserId || c.storeId) throw unavailable();
  } else {
    if (!c.storeId || c.customerUserId) throw unavailable();
    const [store, deny, authority] = await Promise.all([
      tx.store.findUnique({ where: { id: c.storeId }, select: { ownerUserId: true } }),
      tx.userPermission.findFirst({ where: { userId: scope.actorUserId, permission: { key: "store_subscriptions.billing" } }, select: { effect: true } }),
      tx.subscriptionStoreBillingAuthority.findFirst({ where: { storeId: c.storeId, userId: scope.actorUserId, status: "ACTIVE" }, select: { id: true } }),
    ]);
    if (!store || deny?.effect === "DENY" || (store.ownerUserId !== scope.actorUserId && !authority)) throw unavailable();
  }
  return c;
}
async function options(tx: Prisma.TransactionClient, c: Contract, at: Date) {
  if (c.status !== "ACTIVE" || c.cancellationScheduledAt || c.contractTermType !== "ROLLING_MONTH_TO_MONTH" || c.paymentAuthority?.mode !== "PLATFORM_SCHEDULED_TOKEN" || c.paymentAuthority.status !== "ACTIVE" || !c.currentPeriodEnd || !c.paidThroughAt || c.currentPeriodEnd.getTime() !== c.paidThroughAt.getTime() || c.currentPeriodEnd <= at) throw conflict("Plan changes require an active, paid rolling membership.");
  const upcoming = await tx.subscriptionBillingCycle.findMany({ where: { contractId: c.id, periodStart: { gte: c.currentPeriodEnd } }, include: { invoice: { select: { status: true, total: true, payment: { select: { id: true } } } }, renewalJob: { select: { status: true, attemptCount: true } } } });
  const next = upcoming[0];
  if (upcoming.length !== 1 || next.status !== "SCHEDULED" || next.billingDate <= at || next.periodStart.getTime() !== c.currentPeriodEnd.getTime() || next.invoice?.status !== "ISSUED" || next.invoice.payment || (next.renewalJob && (next.renewalJob.status !== "PENDING" || next.renewalJob.attemptCount !== 0))) throw conflict("The upcoming invoice is already in progress. Contact support.");
  const pending = await tx.subscriptionContractChange.findFirst({ where: { contractId: c.id, changeType: "PLAN_CHANGE", status: "SCHEDULED" }, include: { targetPlanVersion: { select: { publicReference: true, displayName: true, priceAmount: true } } } });
  const effectiveAt = next.periodEnd;
  if (pending) return { version: c.version, effectiveAt: pending.effectiveAt.toISOString(), nextBillingAt: next.billingDate.toISOString(), nextAmount: next.invoice.total.toFixed(2), pending: { planReference: pending.targetPlanVersion?.publicReference, displayName: pending.targetPlanVersion?.displayName, price: pending.targetPlanVersion?.priceAmount.toFixed(2) }, plans: [] };
  const plans = await tx.subscriptionPlanVersion.findMany({ where: { programId: c.programId, id: { not: c.planVersionId }, status: "ACTIVE", program: { status: "ACTIVE" }, currency: "ZAR", contractTermType: "ROLLING_MONTH_TO_MONTH", billingInterval: "MONTH", billingIntervalCount: 1, priceAmount: { gt: 0 }, AND: [{ OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] }, { OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: effectiveAt } }] }] }, include: planInclude, orderBy: { priceAmount: "asc" }, take: 100 });
  return { version: c.version, effectiveAt: effectiveAt.toISOString(), nextBillingAt: next.billingDate.toISOString(), nextAmount: next.invoice.total.toFixed(2), pending: null, plans: plans.filter(p => samePolicies(c.planVersion, p)).map(p => ({ id: p.id, fingerprint: fingerprint(c.id, p, effectiveAt), ...terms(p) })) };
}

export async function reviewSubscriptionPlanChange(scope: Scope, database = prisma, ready = canStartSubscriptionCheckout) {
  if (!await ready()) throw new SubscriptionError("CONSOLIDATED_VALIDATION_NOT_APPROVED", "Plan changes require authorised membership sales.");
  return withSerializableRetry(() => database.$transaction(async tx => {
    const c = await owned(tx, scope);
    const review = await options(tx, c, new Date());
    return { ...review, plans: review.plans.map(p => ({ fingerprint: p.fingerprint, plan: p.plan, benefits: p.benefits, policies: p.policies, total: p.total, taxAmount: p.taxAmount, subtotal: p.subtotal })) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

/** The next ISSUED invoice is immutable. Change applies from the following
 * unissued period, only when its own verified payment settles. */
export async function scheduleSubscriptionPlanChange(scope: Scope, input: Schedule, database = prisma, ready = canStartSubscriptionCheckout) {
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.acknowledged !== true || !/^[a-z0-9][a-z0-9._:-]{0,159}$/i.test(input.operationId)) throw new SubscriptionError("SUBSCRIPTION_INVALID_INPUT", "Review and confirm the replacement plan.");
  return withSerializableRetry(() => database.$transaction(async tx => {
    const c = await owned(tx, scope);
    const requestHash = hash([c.id, scope.actorUserId, input.expectedVersion, input.targetPlanReference, input.fingerprint, input.acknowledged]);
    const receipt = await tx.subscriptionOperationReceipt.findUnique({ where: { operationId: input.operationId } });
    if (receipt) {
      if (receipt.contractId !== c.id || receipt.operationType !== "PLAN_CHANGE" || receipt.requestHash !== requestHash || receipt.outcome !== "SCHEDULED") throw conflict("This operation ID was already used.");
      return { outcome: "REPLAY" as const, evidence: receipt.safeEvidence };
    }
    if (c.version !== input.expectedVersion) throw conflict("The membership has changed. Review it again.");
    if (!await ready()) throw new SubscriptionError("CONSOLIDATED_VALIDATION_NOT_APPROVED", "Plan changes require authorised membership sales.");
    const at = new Date();
    const review = await options(tx, c, at);
    const selected = review.plans.find(p => p.plan.reference === input.targetPlanReference && p.fingerprint === input.fingerprint);
    if (!selected) throw conflict("The reviewed plan is no longer available. Review the current options.");
    const id = hash([c.id, input.operationId]);
    const evidence = { planReference: selected.plan.reference, displayName: selected.plan.displayName, price: selected.total, currency: "ZAR", effectiveAt: review.effectiveAt, nextBillingAt: review.nextBillingAt, nextAmount: review.nextAmount, version: c.version + 1 };
    await tx.subscriptionContractChange.create({ data: { publicReference: "subchg_" + id, contractId: c.id, changeType: "PLAN_CHANGE", status: "SCHEDULED", sourceContractVersion: c.version, targetPlanVersionId: selected.id, effectiveAt: new Date(review.effectiveAt), commercialFingerprint: selected.fingerprint, customerAcknowledgedAt: at, operationId: input.operationId, requestHash } });
    await tx.subscriptionContract.update({ where: { id: c.id }, data: { version: { increment: 1 } } });
    await tx.subscriptionOperationReceipt.create({ data: { publicReference: "subop_" + id, contractId: c.id, operationId: input.operationId, operationType: "PLAN_CHANGE", requestHash, outcome: "SCHEDULED", safeEvidence: evidence, completedAt: at } });
    await tx.subscriptionEventIntent.create({ data: { publicReference: "subevt_" + id, contractId: c.id, type: "SUBSCRIPTION_PLAN_CHANGE_SCHEDULED", operationId: input.operationId, safePayload: evidence } });
    return { outcome: "SCHEDULED" as const, evidence };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

/** Locked invoice-processing boundary. Reconstruct only the exact approved
 * version and verify the payer's fingerprint before using its price/benefits. */
export async function scheduledPlanForPeriod(tx: Prisma.TransactionClient, contractId: string, periodStart: Date) {
  const changes = await tx.subscriptionContractChange.findMany({ where: { contractId, changeType: "PLAN_CHANGE", status: "SCHEDULED", effectiveAt: { lte: periodStart } }, include: { targetPlanVersion: { include: planInclude } }, take: 2 });
  if (!changes.length) return null;
  const change = changes[0], plan = change.targetPlanVersion;
  if (changes.length !== 1 || !plan || !["ACTIVE", "RETIRED"].includes(plan.status) || !change.customerAcknowledgedAt || change.effectiveAt.getTime() !== periodStart.getTime() || fingerprint(contractId, plan, periodStart) !== change.commercialFingerprint) throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Scheduled replacement plan evidence is inconsistent.");
  return { change, plan, terms: terms(plan) };
}

export function invoiceMatchesScheduledPlan(invoice: Pick<Prisma.SubscriptionInvoiceGetPayload<object>, "total" | "taxAmount" | "subtotal" | "planSnapshot" | "benefitSnapshot" | "legalDocumentVersion">, replacement: NonNullable<Awaited<ReturnType<typeof scheduledPlanForPeriod>>>) {
  const t = replacement.terms;
  // JSONB does not preserve key order; normalize objects before comparison.
  const canonical = (x: unknown): unknown => Array.isArray(x) ? x.map(canonical) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => [k,canonical(v)])) : x;
  return invoice.total.equals(t.total) && invoice.taxAmount.equals(t.taxAmount) && invoice.subtotal.equals(t.subtotal) && invoice.legalDocumentVersion === t.policies.legal && hash(canonical(invoice.planSnapshot)) === hash(canonical(t.plan)) && hash(canonical(invoice.benefitSnapshot)) === hash(canonical(t.benefits));
}
