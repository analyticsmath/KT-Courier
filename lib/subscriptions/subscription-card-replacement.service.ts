import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { SubscriptionError } from "./errors";
import { canStartSubscriptionCheckout } from "./production-lock";
import { subscriptionPaystackAttemptIdentity } from "./paystack-attempt-identity";
import { PaystackClient, validatePaystackAuthorizationUrl } from "@/lib/payments/providers/paystack/paystack-client";
import { runtimeForCharge } from "./providers/paystack-recurring-provider";
import { scheduledPlanForPeriod, invoiceMatchesScheduledPlan } from "./subscription-plan-change.service";

type Scope = { contractReference: string; actorUserId: string; subjectType: "CUSTOMER" | "STORE" };
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const conflict = (message: string) => new SubscriptionError("SUBSCRIPTION_CONTRACT_CONFLICT", message);
const denied = () => new SubscriptionError("SUBSCRIPTION_ACCESS_DENIED", "Membership is unavailable to this payer.");
const uncertain = () => new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "The card update payment requires verification. Do not pay twice; contact support if it does not resolve.");
export const replacementEmailHash = (email: string) => hash(email.trim().toLowerCase());

export type ReplacementMarker = { type: "SUBSCRIPTION_CARD_REPLACEMENT"; changeId: string; contractId: string; invoiceId: string; authorityId: string; authorityVersion: number; emailHash: string };
export function parseReplacementMarker(value: unknown): ReplacementMarker | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Partial<ReplacementMarker>;
  return v.type === "SUBSCRIPTION_CARD_REPLACEMENT" && [v.changeId,v.contractId,v.invoiceId,v.authorityId].every(x => typeof x === "string" && x.length > 0 && x.length <= 256) &&
    Number.isSafeInteger(v.authorityVersion) && v.authorityVersion! >= 0 && typeof v.emailHash === "string" && /^[a-f0-9]{64}$/.test(v.emailHash) ? v as ReplacementMarker : null;
}

async function owned(tx: Prisma.TransactionClient, scope: Scope) {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionContract" WHERE "publicReference" = ${scope.contractReference} FOR UPDATE`);
  const c = await tx.subscriptionContract.findUnique({ where: { publicReference: scope.contractReference }, include: { paymentAuthority: true, payerUser: { select: { email: true, status: true } } } });
  if (!c || c.subjectType !== scope.subjectType || c.payerUserId !== scope.actorUserId || c.payerUser.status !== "ACTIVE") throw denied();
  if (c.subjectType === "CUSTOMER") { if (c.customerUserId !== scope.actorUserId || c.storeId) throw denied(); }
  else {
    if (!c.storeId || c.customerUserId) throw denied();
    const [store, override, authority] = await Promise.all([
      tx.store.findUnique({ where: { id: c.storeId }, select: { ownerUserId: true } }),
      tx.userPermission.findFirst({ where: { userId: scope.actorUserId, permission: { key: "store_subscriptions.billing" } }, select: { effect: true } }),
      tx.subscriptionStoreBillingAuthority.findFirst({ where: { storeId: c.storeId, userId: scope.actorUserId, status: "ACTIVE" }, select: { id: true } }),
    ]);
    if (!store || override?.effect === "DENY" || (store.ownerUserId !== scope.actorUserId && !authority)) throw denied();
  }
  return c;
}
type Contract = Awaited<ReturnType<typeof owned>>;
async function nextInvoice(tx: Prisma.TransactionClient, c: Contract) {
  if (c.status !== "ACTIVE" || c.cancellationScheduledAt || c.contractTermType !== "ROLLING_MONTH_TO_MONTH" || !c.currentPeriodEnd || !c.paidThroughAt || c.currentPeriodEnd.getTime() !== c.paidThroughAt.getTime() || c.paymentAuthority?.mode !== "PLATFORM_SCHEDULED_TOKEN" || c.paymentAuthority.status !== "ACTIVE" || c.paymentAuthority.provider !== "PAYSTACK" || !c.paymentAuthority.providerTokenReferenceEncrypted || !c.paymentAuthority.providerTokenFingerprint) throw conflict("Card replacement is available on an active rolling card membership.");
  const cycles = await tx.subscriptionBillingCycle.findMany({ where: { contractId: c.id, periodStart: { gte: c.currentPeriodEnd } }, include: { invoice: { include: { payment: { include: { attempts: true } } } }, renewalJob: true } });
  const cycle = cycles[0];
  if (cycles.length !== 1 || cycle.cycleNumber < 2 || cycle.periodStart.getTime() !== c.currentPeriodEnd.getTime() || cycle.billingDate.getTime() !== cycle.periodStart.getTime() || cycle.invoice?.status !== "ISSUED" || cycle.invoice.payerUserId !== c.payerUserId || !cycle.invoice.total.equals(cycle.amountDue)) throw conflict("The next membership invoice is not available.");
  return { cycle, invoice: cycle.invoice, authority: c.paymentAuthority };
}
const invoiceFingerprint = (c: Contract, invoice: { id: string; total: Prisma.Decimal; currency: string; dueAt: Date }) => hash([c.id, c.payerUserId, invoice.id, invoice.total.toFixed(2), invoice.currency, invoice.dueAt.toISOString()]);
async function pending(tx: Prisma.TransactionClient, contractId: string) {
  return tx.subscriptionContractChange.findFirst({ where: { contractId, changeType: "PAYMENT_AUTHORITY_CHANGE", status: "SCHEDULED" } });
}
export async function reviewSubscriptionCardReplacement(scope: Scope, database = prisma) {
  return database.$transaction(async tx => {
    const c = await owned(tx, scope), { cycle, invoice } = await nextInvoice(tx, c);
    const change = await pending(tx, c.id);
    return { version: c.version, amount: invoice.total.toFixed(2), currency: invoice.currency, dueAt: cycle.billingDate.toISOString(), fingerprint: invoiceFingerprint(c, invoice), scheduled: !!change, missedPeriod: !!change && cycle.periodEnd <= new Date(), readyToPay: !!change && cycle.billingDate <= new Date() && cycle.periodEnd > new Date(), paymentPending: !!invoice.payment };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** Scheduling blocks automated charging for the exact next invoice. It does
 * not invalidate the previously verified credential or take a card charge. */
export async function scheduleSubscriptionCardReplacement(scope: Scope, input: { operationId: string; expectedVersion: number; fingerprint: string; acknowledged: true }, database = prisma, ready = canStartSubscriptionCheckout) {
  return withSerializableRetry(() => database.$transaction(async tx => {
    const c = await owned(tx, scope);
    const requestHash = hash([c.id, scope.actorUserId, input.expectedVersion, input.fingerprint, input.acknowledged]);
    const prior = await tx.subscriptionOperationReceipt.findUnique({ where: { operationId: input.operationId } });
    if (prior) {
      if (prior.contractId !== c.id || prior.operationType !== "CARD_REPLACEMENT" || prior.requestHash !== requestHash) throw conflict("This operation ID was already used.");
      return { outcome:"REPLAY" as const, evidence: prior.safeEvidence };
    }
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== c.version || input.acknowledged !== true) throw conflict("The membership changed. Review the card update again.");
    if (!await ready()) throw new SubscriptionError("CONSOLIDATED_VALIDATION_NOT_APPROVED", "Membership payments are not authorised.");
    const { cycle, invoice } = await nextInvoice(tx, c);
    if (invoiceFingerprint(c, invoice) !== input.fingerprint || cycle.billingDate <= new Date() || cycle.status !== "SCHEDULED" || invoice.payment || (cycle.renewalJob && (cycle.renewalJob.status !== "PENDING" || cycle.renewalJob.attemptCount !== 0)) || await pending(tx, c.id)) throw conflict("The next invoice has already been scheduled for payment or has changed.");
    const id = hash([c.id, input.operationId]);
    const evidence = { invoiceReference: invoice.publicReference, amount: invoice.total.toFixed(2), dueAt: cycle.billingDate.toISOString(), currency:invoice.currency };
    await tx.subscriptionContractChange.create({ data: { publicReference: "subchg_" + id, contractId: c.id, changeType:"PAYMENT_AUTHORITY_CHANGE", status:"SCHEDULED", sourceContractVersion:c.version, effectiveAt:cycle.billingDate, commercialFingerprint:input.fingerprint, customerAcknowledgedAt:new Date(), operationId:input.operationId, requestHash } });
    await tx.subscriptionContract.update({ where:{id:c.id},data:{version:{increment:1}} });
    await tx.subscriptionOperationReceipt.create({ data:{ publicReference:"subop_"+id,contractId:c.id,operationId:input.operationId,operationType:"CARD_REPLACEMENT",requestHash,outcome:"SCHEDULED",safeEvidence:evidence,completedAt:new Date() } });
    await tx.subscriptionEventIntent.create({ data: { publicReference:"subevt_"+id, contractId:c.id, type:"SUBSCRIPTION_AUTHORIZATION_REQUIRED",operationId:input.operationId,safePayload:evidence } });
    return { outcome:"SCHEDULED" as const,evidence };
  }, {isolationLevel:Prisma.TransactionIsolationLevel.Serializable}));
}

/** The only caller is the current payer, on or after the exact renewal date.
 * Durable attempt preparation commits before Paystack initialization, and an
 * ambiguous initialization may never be repeated. */
export async function prepareSubscriptionCardReplacement(scope: Scope, database = prisma) {
  if (!await canStartSubscriptionCheckout()) throw new SubscriptionError("CONSOLIDATED_VALIDATION_NOT_APPROVED", "Membership payments are not authorised.");
  const runtime = await runtimeForCharge();
  const prepared = await withSerializableRetry(() => database.$transaction(async tx => {
    const c = await owned(tx, scope), {cycle,invoice,authority} = await nextInvoice(tx,c);
    const change = await pending(tx,c.id);
    if (!change?.customerAcknowledgedAt || change.effectiveAt.getTime() !== cycle.billingDate.getTime() || cycle.billingDate > new Date() || cycle.periodEnd <= new Date() || change.commercialFingerprint !== invoiceFingerprint(c,invoice)) throw conflict("The card update is not yet due or no longer matches the reviewed invoice.");
    const prior = invoice.payment?.attempts[0];
    if (invoice.payment) {
      const marker = parseReplacementMarker(prior?.requestSnapshot);
      if (!prior || invoice.payment.attempts.length !== 1 || invoice.payment.userId !== c.payerUserId || !marker || marker.contractId !== c.id || marker.changeId !== change.id || marker.invoiceId !== invoice.id || marker.authorityId !== authority.id || marker.authorityVersion !== authority.version) throw uncertain();
      if (prior.status === "REQUIRES_ACTION" && prior.redirectUrl && invoice.payment.status === "PROVIDER_PENDING") return { url:validatePaystackAuthorizationUrl(prior.redirectUrl), fresh:false as const };
      throw uncertain();
    }
    if (cycle.status !== "SCHEDULED" || (cycle.renewalJob && (cycle.renewalJob.status !== "PENDING" || cycle.renewalJob.attemptCount !== 0))) throw uncertain();
    const planReplacement = await scheduledPlanForPeriod(tx, c.id, cycle.periodStart);
    if (planReplacement ? !invoiceMatchesScheduledPlan(invoice, planReplacement) : !invoice.total.equals(c.contractedPrice)) throw uncertain();
    const identity = subscriptionPaystackAttemptIdentity(invoice.publicReference);
    if (identity.providerEnvironment !== (runtime.environment === "production" ? "PRODUCTION" : "SANDBOX")) throw uncertain();
    const email = c.payerUser.email.trim();
    if (!email) throw conflict("A valid payer email is required.");
    const amountCents = invoice.total.mul(100);
    if (!amountCents.isInteger() || amountCents.lt(100) || !Number.isSafeInteger(amountCents.toNumber())) throw conflict("The reviewed invoice cannot be used for a new card authorization.");
    const marker: ReplacementMarker = { type:"SUBSCRIPTION_CARD_REPLACEMENT", changeId:change.id,contractId:c.id,invoiceId:invoice.id,authorityId:authority.id,authorityVersion:authority.version,emailHash:replacementEmailHash(email) };
    const operationId = "subscription-card-replacement:"+change.id;
    const payment = await tx.payment.create({data:{ publicReference:"pay_"+randomUUID(), userId:c.payerUserId, subscriptionInvoiceId:invoice.id, subjectType:"SUBSCRIPTION_INVOICE",provider:"PAYSTACK",purpose:"ORDER",status:"PROVIDER_PENDING",amount:invoice.total,currency:"ZAR",creationIdempotencyKey:operationId,creationRequestHash:hash(marker),latestAttemptNumber:1,version:1,metadata:{subjectType:"SUBSCRIPTION_INVOICE",invoiceReference:invoice.publicReference,renewal:true} }});
    const attempt = await tx.paymentAttempt.create({data:{paymentId:payment.id,publicReference:"pat_"+randomUUID(),attemptNumber:1,provider:"PAYSTACK",idempotencyKey:operationId+":attempt",requestHash:hash(marker),...identity,status:"REQUESTING",amount:invoice.total,currency:"ZAR",requestSnapshot:marker,startedAt:new Date()}});
    await tx.paymentStatusHistory.createMany({data:[{paymentId:payment.id,fromStatus:null,toStatus:"CREATED",reasonCode:"SUBSCRIPTION_CARD_REPLACEMENT_REQUESTED",actorType:"PAYER",actorId:scope.actorUserId},{paymentId:payment.id,attemptId:attempt.id,fromStatus:"CREATED",toStatus:"PROVIDER_PENDING",reasonCode:"SUBSCRIPTION_CARD_REPLACEMENT_PREPARED",actorType:"SYSTEM"}]});
    await tx.subscriptionBillingCycle.update({where:{id:cycle.id},data:{status:"PAYMENT_PENDING"}});
    await tx.subscriptionRenewalJob.upsert({where:{billingCycleId:cycle.id},create:{publicReference:"subrenew_"+randomUUID(),contractId:c.id,billingCycleId:cycle.id,status:"PROCESSING",operationId:"subscription-renewal:"+cycle.id,requestHash:"cycle:"+cycle.id,attemptCount:1,nextAttemptAt:new Date()},update:{status:"PROCESSING",attemptCount:1}});
    return { fresh:true as const, attemptId:attempt.id, merchantReference:attempt.merchantReference, email, amountCents:amountCents.toNumber(), store:!!c.storeId };
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable}));
  if (!prepared.fresh) return {url:prepared.url};
  try {
    const callbackUrl = new URL(prepared.store ? "/store/subscription" : "/account/membership",runtime.appOrigin).toString();
    const response = await new PaystackClient({secretKey:runtime.secretKey}).initializeTransaction({email:prepared.email,amountCents:prepared.amountCents,reference:prepared.merchantReference,callbackUrl,channels:["card"]},AbortSignal.timeout(15000));
    const url = validatePaystackAuthorizationUrl(response.authorization_url);
    const changed = await database.paymentAttempt.updateMany({where:{id:prepared.attemptId,status:"REQUESTING"},data:{status:"REQUIRES_ACTION",redirectUrl:url,checkoutActionType:"REDIRECT_GET",checkoutPreparedAt:new Date(),version:{increment:1}}});
    if (!changed.count) throw uncertain();
    return {url};
  } catch { throw uncertain(); }
}

/** The canonical payment application must validate the exact replacement
 * marker independently of the UI, and only then may it rotate the vault. */
export async function replacementChangeForAttempt(tx: Prisma.TransactionClient, marker: ReplacementMarker, input: {contractId:string;invoiceId:string;authorityId:string;authorityVersion:number;cycleNumber:number;periodStart:Date;payerUserId:string;total:Prisma.Decimal;currency:string;dueAt:Date}) {
  if (input.cycleNumber < 2 || marker.contractId!==input.contractId || marker.invoiceId!==input.invoiceId || marker.authorityId!==input.authorityId || marker.authorityVersion!==input.authorityVersion) return null;
  const c = await tx.subscriptionContractChange.findUnique({where:{id:marker.changeId}});
  return c?.contractId===input.contractId && c.changeType==="PAYMENT_AUTHORITY_CHANGE" && c.status==="SCHEDULED" && c.customerAcknowledgedAt && c.effectiveAt.getTime()===input.periodStart.getTime() && c.commercialFingerprint===hash([input.contractId,input.payerUserId,input.invoiceId,input.total.toFixed(2),input.currency,input.dueAt.toISOString()]) ? c : null;
}
