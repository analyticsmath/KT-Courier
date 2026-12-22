import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { SubscriptionError } from "./errors";
import { canStartSubscriptionCheckout } from "./production-lock";
import { openSubscriptionAuthorization, subscriptionAuthorizationFingerprint } from "./providers/paystack-authorization-vault";

type Action = "PAUSE" | "RESUME";
type Input = { contractReference: string; actorUserId: string; subjectType: "CUSTOMER" | "STORE"; action: Action; expectedVersion: number; operationId: string; acknowledged: true };
const conflict = (message: string) => new SubscriptionError("SUBSCRIPTION_CONTRACT_CONFLICT", message);
const denied = () => new SubscriptionError("SUBSCRIPTION_ACCESS_DENIED", "Membership is unavailable to this payer.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** A pause is a stop on future debits, not a refund or an extension of paid benefits.
 * Resuming is deliberately limited to the paid period: no retroactive debits. */
export async function setSubscriptionRenewalState(input: Input, database = prisma, ready = canStartSubscriptionCheckout) {
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.acknowledged !== true ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(input.operationId)) throw new SubscriptionError("SUBSCRIPTION_INVALID_INPUT", "A membership version, operation ID and confirmation are required.");
  return withSerializableRetry(() => database.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionContract" WHERE "publicReference" = ${input.contractReference} FOR UPDATE`);
    const c = await tx.subscriptionContract.findUnique({ where: { publicReference: input.contractReference }, include: { paymentAuthority: true } });
    if (!c || c.subjectType !== input.subjectType || c.payerUserId !== input.actorUserId) throw denied();
    if (input.subjectType === "CUSTOMER") {
      if (c.customerUserId !== input.actorUserId || c.storeId) throw denied();
    } else {
      if (!c.storeId || c.customerUserId) throw denied();
      const [store, override, authority] = await Promise.all([
        tx.store.findUnique({ where: { id: c.storeId }, select: { ownerUserId: true } }),
        tx.userPermission.findFirst({ where: { userId: input.actorUserId, permission: { key: "store_subscriptions.manage" } }, select: { effect: true } }),
        tx.subscriptionStoreBillingAuthority.findFirst({ where: { storeId: c.storeId, userId: input.actorUserId, status: "ACTIVE" }, select: { id: true } }),
      ]);
      if (!store || override?.effect === "DENY" || (store.ownerUserId !== input.actorUserId && !authority)) throw denied();
    }
    const operationType = "RENEWAL_" + input.action;
    const requestHash = digest([c.id, input.actorUserId, input.subjectType, input.action, input.expectedVersion, input.acknowledged]);
    const prior = await tx.subscriptionOperationReceipt.findUnique({ where: { operationId: input.operationId } });
    if (prior) {
      if (prior.contractId !== c.id || prior.operationType !== operationType || prior.requestHash !== requestHash || prior.outcome !== "APPLIED") throw conflict("This operation ID was already used with different membership instructions.");
      return { outcome: "REPLAY" as const, evidence: prior.safeEvidence };
    }
    if (c.version !== input.expectedVersion) throw conflict("Membership has changed. Refresh before continuing.");
    const pa = c.paymentAuthority;
    const pausing = input.action === "PAUSE";
    const before = pausing ? "ACTIVE" : "PAUSED";
    const after = pausing ? "PAUSED" : "ACTIVE";
    if (c.status !== before || c.contractTermType !== "ROLLING_MONTH_TO_MONTH" || c.cancellationScheduledAt || !pa || pa.provider !== "PAYSTACK" || pa.mode !== "PLATFORM_SCHEDULED_TOKEN" || pa.status !== before) throw conflict("This membership does not support the requested renewal change.");
    const at = new Date();
    if (!c.currentPeriodEnd || !c.paidThroughAt || c.paidThroughAt.getTime() !== c.currentPeriodEnd.getTime() || c.paidThroughAt <= at) throw conflict("The paid period has ended or cannot be verified. Cancel and review a new membership instead.");
    // Refuse when any upcoming invoice is already in a payment or recovery
    // workflow. Serializable isolation fences concurrent renewal preparation.
    const cycles = await tx.subscriptionBillingCycle.findMany({ where: { contractId: c.id, periodStart: { gte: c.currentPeriodEnd } }, include: { invoice: { select: { status: true, payment: { select: { id: true } } } }, renewalJob: { select: { status: true, attemptCount: true } } } });
    if (cycles.length !== 1 || cycles.some(cycle => cycle.status !== "SCHEDULED" || cycle.billingDate <= at || cycle.periodStart.getTime() !== c.currentPeriodEnd!.getTime() || cycle.invoice?.status !== "ISSUED" || !!cycle.invoice.payment || (cycle.renewalJob !== null && (cycle.renewalJob.status !== "PENDING" || cycle.renewalJob.attemptCount !== 0)))) throw conflict("The next invoice is not in an untouched scheduled state. Contact support before changing renewal.");
    if (!pausing) {
      if (!await ready()) throw new SubscriptionError("CONSOLIDATED_VALIDATION_NOT_APPROVED", "Renewal cannot be re-enabled until membership sales are authorised.");
      if (!pa.authorisedAt || !pa.providerTokenReferenceEncrypted || !pa.providerTokenFingerprint) throw conflict("Payment authority must be verified before resuming renewal.");
      const token = openSubscriptionAuthorization(pa.publicReference, pa.providerTokenReferenceEncrypted);
      if (token.kind !== "AUTHORIZED" || subscriptionAuthorizationFingerprint(pa.publicReference, token) !== pa.providerTokenFingerprint) throw conflict("Payment authority must be verified before resuming renewal.");
    }
    const id = digest([c.id, input.operationId]);
    const evidence = { status: after, version: c.version + 1, paidThroughAt: c.paidThroughAt.toISOString(), nextBillingAt: cycles[0].billingDate.toISOString(), effectiveAt: at.toISOString() };
    await tx.subscriptionContract.update({ where: { id: c.id }, data: { status: after, version: { increment: 1 } } });
    await tx.subscriptionPaymentAuthority.update({ where: { id: pa.id }, data: { status: after, pausedAt: pausing ? at : null, version: { increment: 1 } } });
    await tx.subscriptionContractChange.create({ data: { publicReference: "subchg_" + id, contractId: c.id, changeType: input.action, status: "APPLIED", sourceContractVersion: c.version, effectiveAt: at, commercialFingerprint: c.commercialFingerprint, customerAcknowledgedAt: at, appliedAt: at, operationId: input.operationId, requestHash } });
    await tx.subscriptionContractStatusHistory.create({ data: { contractId: c.id, fromStatus: before, toStatus: after, actorType: "PAYER", actorUserId: input.actorUserId, operationId: input.operationId, reasonCode: operationType, safeMetadata: evidence } });
    await tx.subscriptionOperationReceipt.create({ data: { publicReference: "subop_" + id, contractId: c.id, operationId: input.operationId, operationType, requestHash, outcome: "APPLIED", safeEvidence: evidence, completedAt: at } });
    return { outcome: "APPLIED" as const, evidence };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
