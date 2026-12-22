import { subscriptionPaystackAttemptIdentity } from "./paystack-attempt-identity";
import { nextMonthlyBillingBoundary } from "./billing-calendar";
import { scheduledPlanForPeriod, invoiceMatchesScheduledPlan } from "./subscription-plan-change.service";
import { assertSubscriptionsProductionReady, resolveSubscriptionsGovernedReady } from "@/lib/subscriptions/production-lock";
import type { RecurringPaymentProvider } from "@/lib/subscriptions/providers/recurring-payment-provider";
import { Prisma } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { onVerifiedSubscriptionPaymentSucceeded } from "@/lib/subscriptions/subscription-payment-success-hook.service";
import { createPrismaSubscriptionPaymentSuccessHookRepository } from "@/lib/subscriptions/subscription-payment-success-hook.service";

export type SubscriptionRenewalLifecycleRepository = Readonly<{
  createNextCycle(input: Readonly<{ contractReference: string; operationId: string; at: Date }>): Promise<Readonly<{ outcome: "CREATED" | "REPLAY" | "NOT_DUE" | "CANCELLED" | "RECONCILIATION_REQUIRED"; billingCycleReference?: string; invoiceReference?: string }>>;
  prepareRenewal(input: Readonly<{ billingCycleReference: string; operationId: string }>): Promise<Readonly<{ outcome: "PREPARED" | "REPLAY" | "CANCELLED" | "RECONCILIATION_REQUIRED"; authorityReference?: string; invoiceReference?: string; paymentReference?: string; amount?: string; authorityMode?: "PROVIDER_MANAGED_SUBSCRIPTION" | "PLATFORM_SCHEDULED_TOKEN" }>>;
  applyVerifiedRenewal(input: Readonly<{ paymentId: string; invoiceReference: string; operationId: string }>): Promise<Readonly<{ outcome: "APPLIED" | "REPLAY" | "RECONCILIATION_REQUIRED" }>>;
}>;

/** Creates a unique next cycle/invoice before the provider billing date; it never fabricates a late invoice. */
export async function createNextSubscriptionBillingCycle(repository: SubscriptionRenewalLifecycleRepository, input: Readonly<{ contractReference: string; operationId: string; at?: Date }>) {
  return repository.createNextCycle({ ...input, at: input.at ?? new Date() });
}

/** Provider-managed mode sends no platform token charge. It durably prepares the exact next invoice for ITN. */
export async function prepareSubscriptionRenewalPayment(repository: SubscriptionRenewalLifecycleRepository, input: Readonly<{ billingCycleReference: string; operationId: string }>) {
  return repository.prepareRenewal(input);
}

/** Called only after Phase 12 has verified a provider-managed recurring ITN against the prepared invoice. */
export async function applyVerifiedSubscriptionRenewal(repository: SubscriptionRenewalLifecycleRepository, input: Readonly<{ paymentId: string; invoiceReference: string; operationId: string }>) {
  return repository.applyVerifiedRenewal(input);
}

/**
 * A platform charge uses the concrete provider’s durable dispatch fence.
 * UNKNOWN outcomes must be verified without repeating the charge.
 */
export async function requestPlatformScheduledTokenRenewal(provider: RecurringPaymentProvider, input: Readonly<{ authorityReference: string; invoiceReference: string; paymentReference: string; amount: string; operationId: string; testApproval?: { approved: true } }>) {
  if (input.testApproval || !await resolveSubscriptionsGovernedReady().catch(() => false)) assertSubscriptionsProductionReady("RECURRING_CHARGE", input.testApproval);
  return provider.chargeBillingCycle({ authorityReference: input.authorityReference, invoiceReference: input.invoiceReference, paymentReference: input.paymentReference, amount: input.amount, currency: "ZAR", operationId: input.operationId });
}

/* eslint-disable @typescript-eslint/no-explicit-any -- generated Phase 22 client validation is deferred. */
const db = prisma as any;
const ref = (prefix: string) => `${prefix}_${randomBytes(12).toString("base64url")}`;

/** Concrete repository for the provider-managed renewal path. It prepares the exact invoice and Phase 12 attempt before any ITN can apply it. */
export function createPrismaSubscriptionRenewalLifecycleRepository(database: any = db): SubscriptionRenewalLifecycleRepository {
  return Object.freeze({
    async createNextCycle(input) {
      return database.$transaction(async (tx: any) => {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionContract" WHERE "publicReference" = ${input.contractReference} FOR UPDATE`);
        const contract = await tx.subscriptionContract.findUnique({ where: { publicReference: input.contractReference }, include: { billingCycles: { include: { invoice: true }, orderBy: { cycleNumber: "desc" }, take: 1 } } });
        if (!contract || !["ACTIVE", "GRACE", "PAST_DUE"].includes(contract.status)) return { outcome: contract?.status === "CANCELLATION_SCHEDULED" ? "CANCELLED" as const : "RECONCILIATION_REQUIRED" as const };
        const prior = contract.billingCycles[0];
        if (!prior) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (contract.cancellationEffectiveAt && prior.periodEnd >= contract.cancellationEffectiveAt) return { outcome: "CANCELLED" as const };
        if (prior.periodStart > input.at && prior.invoice) return { outcome: "NOT_DUE" as const };
        // Historical releases created the scheduled cycle without its invoice.
        // Repair only BEFORE billing, from the immediately preceding paid cycle
        // with canonical settlement evidence. Never fabricate a late invoice.
        if (!prior.invoice) {
          if (prior.status !== "SCHEDULED" || prior.cycleNumber < 2 || prior.billingDate <= input.at) return { outcome: "RECONCILIATION_REQUIRED" as const };
          const paid = await tx.subscriptionBillingCycle.findUnique({ where: { contractId_cycleNumber: { contractId: contract.id, cycleNumber: prior.cycleNumber - 1 } }, include: { invoice: true, settlement: true } });
          if (!paid?.invoice || paid.status !== "PAID" || paid.invoice.status !== "PAID" || paid.settlement?.status !== "SETTLED" || paid.settlement.invoiceId !== paid.invoice.id || paid.periodEnd.getTime() !== prior.periodStart.getTime() || prior.billingDate.getTime() !== prior.periodStart.getTime() || paid.invoice.payerUserId !== contract.payerUserId || paid.invoice.currency !== prior.currency || !new Prisma.Decimal(prior.amountDue).equals(paid.invoice.total) || !new Prisma.Decimal(contract.contractedPrice).equals(paid.invoice.total)) return { outcome: "RECONCILIATION_REQUIRED" as const };
          const first = paid.cycleNumber === 1 ? paid : await tx.subscriptionBillingCycle.findUnique({ where: { contractId_cycleNumber: { contractId: contract.id, cycleNumber: 1 } }, select: { periodStart: true } });
          if (!first || prior.periodEnd.getTime() !== nextMonthlyBillingBoundary(prior.periodStart, first.periodStart.getUTCDate()).getTime()) return { outcome: "RECONCILIATION_REQUIRED" as const };
          if (await scheduledPlanForPeriod(tx, contract.id, prior.periodStart)) return { outcome: "RECONCILIATION_REQUIRED" as const };
          const invoice = await tx.subscriptionInvoice.upsert({ where: { billingCycleId: prior.id }, create: { publicReference: ref("subinv"), invoiceNumber: ref("INV"), contractId: contract.id, billingCycleId: prior.id, payerUserId: contract.payerUserId, status: "ISSUED", currency: prior.currency, subtotal: paid.invoice.subtotal, taxAmount: paid.invoice.taxAmount, total: paid.invoice.total, planSnapshot: paid.invoice.planSnapshot, benefitSnapshot: paid.invoice.benefitSnapshot, supplierSnapshot: paid.invoice.supplierSnapshot, legalDocumentVersion: paid.invoice.legalDocumentVersion, issuedAt: input.at, dueAt: prior.billingDate }, update: {} });
          return { outcome: "CREATED" as const, billingCycleReference: prior.publicReference, invoiceReference: invoice.publicReference };
        }
        // Do not stack invoices behind an unpaid, void or refunded cycle.
        if (prior.status !== "PAID" || prior.invoice.status !== "PAID") return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (prior.periodEnd <= input.at) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const existing = await tx.subscriptionBillingCycle.findUnique({ where: { contractId_cycleNumber: { contractId: contract.id, cycleNumber: prior.cycleNumber + 1 } }, include: { invoice: true } });
        if (existing?.invoice) return { outcome: "REPLAY" as const, billingCycleReference: existing.publicReference, invoiceReference: existing.invoice.publicReference };
        const firstCycle = prior.cycleNumber === 1 ? prior : await tx.subscriptionBillingCycle.findUnique({ where: { contractId_cycleNumber: { contractId: contract.id, cycleNumber: 1 } }, select: { periodStart: true } });
        if (!firstCycle) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const periodStart = prior.periodEnd; const periodEnd = nextMonthlyBillingBoundary(periodStart, firstCycle.periodStart.getUTCDate());
        if (await scheduledPlanForPeriod(tx, contract.id, periodStart)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const cycle = await tx.subscriptionBillingCycle.create({ data: { publicReference: ref("subcyc"), contractId: contract.id, cycleNumber: prior.cycleNumber + 1, periodStart, periodEnd, billingDate: periodStart, status: "SCHEDULED", currency: "ZAR", amountDue: contract.contractedPrice, amountPaid: "0.00" } });
        const invoice = await tx.subscriptionInvoice.create({ data: { publicReference: ref("subinv"), invoiceNumber: ref("INV"), contractId: contract.id, billingCycleId: cycle.id, payerUserId: contract.payerUserId, status: "ISSUED", currency: "ZAR", subtotal: prior.invoice.subtotal, taxAmount: prior.invoice.taxAmount, total: prior.invoice.total, planSnapshot: prior.invoice.planSnapshot, benefitSnapshot: prior.invoice.benefitSnapshot, supplierSnapshot: prior.invoice.supplierSnapshot, legalDocumentVersion: prior.invoice.legalDocumentVersion, dueAt: periodStart } });
        return { outcome: "CREATED" as const, billingCycleReference: cycle.publicReference, invoiceReference: invoice.publicReference };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },
    async prepareRenewal(input) {
      return database.$transaction(async (tx: any) => {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionBillingCycle" WHERE "publicReference" = ${input.billingCycleReference} FOR UPDATE`);
        const cycle = await tx.subscriptionBillingCycle.findUnique({ where: { publicReference: input.billingCycleReference }, include: { invoice: true, contract: { include: { paymentAuthority: true } } } });
        if (!cycle?.invoice || !cycle.contract.paymentAuthority) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (["PAUSED", "CANCELLATION_SCHEDULED", "CANCELLED"].includes(cycle.contract.status)) return { outcome: "CANCELLED" as const };
        // A payer has chosen hosted re-authorization for this invoice. It is
        // not a scheduled token charge, even if a worker selected a stale row.
        if (await tx.subscriptionContractChange.findFirst({ where: { contractId: cycle.contractId, changeType: "PAYMENT_AUTHORITY_CHANGE", status: "SCHEDULED" }, select: { id: true } })) return { outcome: "CANCELLED" as const };
        const authority = cycle.contract.paymentAuthority;
        if (authority.status !== "ACTIVE" || !authority.authorisedAt || authority.provider !== "PAYSTACK" || (authority.mode !== "PROVIDER_MANAGED_SUBSCRIPTION" && (authority.mode !== "PLATFORM_SCHEDULED_TOKEN" || !authority.providerTokenReferenceEncrypted || !authority.providerTokenFingerprint))) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (!["ACTIVE", "GRACE", "PAST_DUE"].includes(cycle.contract.status) || !["SCHEDULED", "INVOICE_CREATED", "PAYMENT_PENDING"].includes(cycle.status)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (authority.mode === "PLATFORM_SCHEDULED_TOKEN" && (cycle.billingDate > new Date() || cycle.cycleNumber < 2)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        try {
          const replacement = await scheduledPlanForPeriod(tx, cycle.contractId, cycle.periodStart);
          if (replacement ? !invoiceMatchesScheduledPlan(cycle.invoice, replacement) : !new Prisma.Decimal(cycle.invoice.total).equals(cycle.contract.contractedPrice)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        } catch { return { outcome: "RECONCILIATION_REQUIRED" as const }; }
        const priorPayment = await tx.payment.findUnique({ where: { subscriptionInvoiceId: cycle.invoice.id } });
        if (priorPayment) return { outcome: "REPLAY" as const, authorityMode: authority.mode, authorityReference: cycle.contract.paymentAuthority.publicReference, invoiceReference: cycle.invoice.publicReference, paymentReference: priorPayment.publicReference, amount: priorPayment.amount.toFixed(2) };
        // Resolve before writing any new payment. Missing/mismatched runtime
        // evidence goes to reconciliation rather than inventing test metadata.
        let identity;
        try { identity = subscriptionPaystackAttemptIdentity(cycle.invoice.publicReference); }
        catch { return { outcome: "RECONCILIATION_REQUIRED" as const }; }
        const payment = await tx.payment.create({ data: { publicReference: ref("pay"), userId: cycle.contract.payerUserId, orderId: null, marketplaceCheckoutId: null, marketplaceOrderId: null, subscriptionInvoiceId: cycle.invoice.id, subjectType: "SUBSCRIPTION_INVOICE", provider: "PAYSTACK", purpose: "ORDER", status: "PROVIDER_PENDING", amount: cycle.invoice.total, currency: "ZAR", creationIdempotencyKey: `subscription-renewal:${cycle.id}`, creationRequestHash: createHash("sha256").update(`subscription-renewal-invoice:${cycle.invoice.id}`).digest("hex"), latestAttemptNumber: 1, version: 1, metadata: { subjectType: "SUBSCRIPTION_INVOICE", invoiceReference: cycle.invoice.publicReference, renewal: true } } });
        await tx.paymentAttempt.create({ data: { paymentId: payment.id, publicReference: ref("pat"), attemptNumber: 1, provider: "PAYSTACK", idempotencyKey: `subscription-renewal-attempt:${cycle.invoice.id}`, requestHash: createHash("sha256").update(`subscription-renewal-attempt:${cycle.invoice.id}`).digest("hex"), ...identity, status: "REQUESTING", amount: cycle.invoice.total, currency: "ZAR", startedAt: new Date(), version: 0 } });
        await tx.subscriptionBillingCycle.update({ where: { id: cycle.id }, data: { status: "PAYMENT_PENDING" } });
        await tx.subscriptionRenewalJob.upsert({ where: { billingCycleId: cycle.id }, create: { publicReference: ref("subrenew"), contractId: cycle.contractId, billingCycleId: cycle.id, status: "PAYMENT_PENDING", operationId: `subscription-renewal:${cycle.id}`, requestHash: `cycle:${cycle.id}`, attemptCount: 0, nextAttemptAt: new Date() }, update: { status: "PAYMENT_PENDING" } });
        return { outcome: "PREPARED" as const, authorityMode: authority.mode, authorityReference: cycle.contract.paymentAuthority.publicReference, invoiceReference: cycle.invoice.publicReference, paymentReference: payment.publicReference, amount: payment.amount.toFixed(2) };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },
    async applyVerifiedRenewal(input) {
      const payment = await database.payment.findUnique({ where: { id: input.paymentId }, include: { subscriptionInvoice: true } });
      if (!payment?.subscriptionInvoice || payment.subscriptionInvoice.publicReference !== input.invoiceReference || payment.status !== "SUCCEEDED") return { outcome: "RECONCILIATION_REQUIRED" as const };
      await onVerifiedSubscriptionPaymentSucceeded(createPrismaSubscriptionPaymentSuccessHookRepository(database), payment.id);
      return { outcome: payment.subscriptionInvoice.status === "PAID" ? "REPLAY" as const : "APPLIED" as const };
    },
  });
}
