import { PaystackClient } from "@/lib/payments/providers/paystack/paystack-client";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import { openSubscriptionAuthorization, sealSubscriptionAuthorization, subscriptionAuthorizationFingerprint, verifiedSubscriptionAuthorization } from "./providers/paystack-authorization-vault";
import { subscriptionPaystackMerchantReference } from "./paystack-attempt-identity";
import { nextMonthlyBillingBoundary } from "./billing-calendar";
import { parseReplacementMarker, replacementChangeForAttempt, replacementEmailHash } from "./subscription-card-replacement.service";
import { scheduledPlanForPeriod, invoiceMatchesScheduledPlan } from "./subscription-plan-change.service";
import { assertPaymentSubjectIntegrity } from "@/lib/payments/payment-subject-policy";
import { SubscriptionError } from "@/lib/subscriptions/errors";
import { prisma } from "@/lib/db/prisma";
import { Prisma } from "@prisma/client";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { subscriptionInvoiceSettlementPosting } from "@/lib/subscriptions/subscription-ledger-policy";
import { matchesSubscriptionVerifyFundingReceipt, recoveredPaymentReceiptInclude } from "@/lib/payments/verified-parcel-receipt";
import { isBoundCourierExternalReceipt } from "@/lib/payments/canonical-external-receipt";
import { resolveSubscriptionProviderEvent } from "@/lib/subscriptions/subscription-provider-event-resolution.service";

type VerifiedAuthority = Readonly<{ priorSealed: string; sealed: string; fingerprint: string; authorityId: string; replacementChangeId?: string }>;

export type SubscriptionPaymentSuccessHookRepository = Readonly<{
  getSuccessfulSubscriptionPayment(paymentId: string): Promise<Readonly<{ id: string; subjectType: "COURIER_ORDER" | "MARKETPLACE_CHECKOUT" | "SUBSCRIPTION_INVOICE"; userId: string | null; orderId: string | null; marketplaceCheckoutId: string | null; marketplaceOrderId: string | null; subscriptionInvoiceId: string | null; subscriptionInvoicePayerUserId: string | null; status: string; verifiedAuthority?: VerifiedAuthority; providerEvent?: Readonly<{ merchantInvoiceReference: string; preparedInvoiceReference: string; providerPaymentReference: string; previousProviderPaymentReference: string | null; providerTokenFingerprint: string | null; expectedTokenFingerprint: string | null; amount: string; invoiceAmount: string; currency: string; invoiceCurrency: string; providerEnvironment: "SANDBOX" | "PRODUCTION"; preparedEnvironment: "SANDBOX" | "PRODUCTION"; cycleNumber: number; invoiceStatus: "ISSUED" | "PAID" | "VOID" | "REFUNDED" }> }> | null>;
  settleAndActivatePaidInvoice(input: Readonly<{ paymentId: string; invoiceId: string; operationId: string; verifiedAuthority?: VerifiedAuthority }>): Promise<Readonly<{ outcome: "ACTIVATED" | "DUPLICATE" | "RECONCILIATION_REQUIRED" }>>;
  openApplicationReconciliation(input: Readonly<{ paymentId: string; invoiceId: string; reason: string }>): Promise<void>;
}>;

/**
 * Invoked only from Phase 12's post-commit verified-success callback. It
 * cannot be reached by a return page, customer API, or admin mutation.
 */
export async function onVerifiedSubscriptionPaymentSucceeded(repository: SubscriptionPaymentSuccessHookRepository, paymentId: string): Promise<void> {
  const payment = await repository.getSuccessfulSubscriptionPayment(paymentId);
  if (!payment || payment.subjectType !== "SUBSCRIPTION_INVOICE") return;
  assertPaymentSubjectIntegrity(payment);
  if (payment.status !== "SUCCEEDED" || !payment.subscriptionInvoiceId) throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Verified payment is not coherent with its subscription invoice.");
  // Phase 12 has already verified the ITN, but activation still requires the
  // immutable subscription projection of that exact event. A successful
  // Payment without this evidence remains successful and held for recovery.
  if (!payment.providerEvent) {
    await repository.openApplicationReconciliation({ paymentId: payment.id, invoiceId: payment.subscriptionInvoiceId, reason: "PROVIDER_EVENT_MISSING" });
    throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Verified subscription evidence is missing.");
  }
  const event = payment.providerEvent;
  const classification = resolveSubscriptionProviderEvent({
    merchantInvoiceReference: event.merchantInvoiceReference,
    preparedInvoiceReference: event.preparedInvoiceReference,
    providerPaymentReference: event.providerPaymentReference,
    previousProviderPaymentReference: event.previousProviderPaymentReference,
    // The Phase 12 receipt retains only the fingerprint, never its raw token.
    providerToken: null,
    expectedTokenFingerprint: null,
    payerUserId: payment.userId ?? "",
    invoicePayerUserId: payment.subscriptionInvoicePayerUserId ?? "",
    amount: event.amount,
    invoiceAmount: event.invoiceAmount,
    currency: event.currency,
    invoiceCurrency: event.invoiceCurrency,
    providerEnvironment: event.providerEnvironment,
    preparedEnvironment: event.preparedEnvironment,
    cycleNumber: event.cycleNumber,
    invoiceStatus: event.invoiceStatus,
  });
  const tokenMismatch = Boolean(event.expectedTokenFingerprint && event.providerTokenFingerprint !== event.expectedTokenFingerprint);
  if (classification === "RECONCILIATION_REQUIRED" || tokenMismatch) {
    await repository.openApplicationReconciliation({ paymentId: payment.id, invoiceId: payment.subscriptionInvoiceId, reason: tokenMismatch ? "PROVIDER_TOKEN_MISMATCH" : "PROVIDER_EVENT_MISMATCH" });
    throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Verified subscription evidence does not match.");
  }
  if (classification === "DUPLICATE") return;
  let result;
  try {
    result = await repository.settleAndActivatePaidInvoice({ paymentId: payment.id, invoiceId: payment.subscriptionInvoiceId, operationId: `subscription-activation:${payment.id}`, ...(payment.verifiedAuthority ? { verifiedAuthority: payment.verifiedAuthority } : {}) });
  } catch (error) {
    await repository.openApplicationReconciliation({ paymentId: payment.id, invoiceId: payment.subscriptionInvoiceId, reason: "APPLICATION_FAILURE" });
    throw error;
  }
  if (result.outcome === "RECONCILIATION_REQUIRED") {
    await repository.openApplicationReconciliation({ paymentId: payment.id, invoiceId: payment.subscriptionInvoiceId, reason: "PAYMENT_SUCCEEDED_CONTRACT_INACTIVE" });
    throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Verified subscription could not be activated.");
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 22 schema generation is deferred. */
const db = prisma as any;
const subscriptionReceiptInclude = {
  ...recoveredPaymentReceiptInclude,
  successWebhookEvent: true,
  successLedgerJournal: { include: { entries: { include: { account: true } }, reversalJournal: { select: { id: true } } } },
} satisfies Prisma.PaymentInclude;
type SubscriptionFundingPayment = Prisma.PaymentGetPayload<{ include: typeof subscriptionReceiptInclude }>;

/** Receipt admission is identical in the preflight and the locked settlement.
 * A signed event must be the applied event for this attempt and this journal,
 * not just a persisted event object with an authorization fingerprint. */
function verifiedSubscriptionFunding(payment: SubscriptionFundingPayment, authorityMode: string | undefined): boolean {
  if (payment.subjectType !== "SUBSCRIPTION_INVOICE" || payment.provider !== "PAYSTACK" ||
      payment.status !== "SUCCEEDED" || payment.isQaAcceptance || payment.qaAcceptanceRunId ||
      !payment.succeededAt || !payment.providerConfirmedAt ||
      !["CLEAR", "RESOLVED"].includes(payment.reconciliationStatus) ||
      !isBoundCourierExternalReceipt(payment)) return false;
  const event = payment.successWebhookEvent;
  const attempt = payment.successfulAttempt;
  if (!attempt || attempt.id !== payment.successfulAttemptId || attempt.paymentId !== payment.id ||
      attempt.status !== "SUCCEEDED" || attempt.provider !== "PAYSTACK" ||
      attempt.currency !== payment.currency || !attempt.amount.eq(payment.amount) ||
      !attempt.providerReference) return false;
  if (!event) return authorityMode === "PLATFORM_SCHEDULED_TOKEN" &&
    !payment.successWebhookEventId && matchesSubscriptionVerifyFundingReceipt(payment);
  return event.id === payment.successWebhookEventId && event.paymentId === payment.id &&
    event.attemptId === attempt.id && event.provider === attempt.provider &&
    event.environment === attempt.providerEnvironment && event.merchantReference === attempt.merchantReference &&
    event.ledgerJournalId === payment.successLedgerJournalId && event.processingStatus === "APPLIED" &&
    event.sourceAddressVerified && event.signatureVerified && event.merchantVerified &&
    event.amountVerified && event.providerDataVerified;
}
const safeReference = (prefix: string, value: string) => `${prefix}_${value.replace(/[^A-Za-z0-9_-]/g, "").slice(-36)}`;

export function createPrismaSubscriptionPaymentSuccessHookRepository(database: any = db): SubscriptionPaymentSuccessHookRepository {
  return Object.freeze({
    async getSuccessfulSubscriptionPayment(paymentId) {
      const payment = await database.payment.findUnique({ where: { id: paymentId }, include: { ...subscriptionReceiptInclude, subscriptionInvoice: { include: { billingCycle: true, contract: { include: { paymentAuthority: true } } } } } });
      if (!payment) return null;
      const invoice = payment.subscriptionInvoice;
      // A reversed or mismatched receipt cannot activate benefits. A signed
      // event takes precedence; an invalid pointer may not fall back to Verify.
      const fundingVerified = verifiedSubscriptionFunding(payment, invoice?.contract.paymentAuthority?.mode);
      const event = fundingVerified ? payment.successWebhookEvent : null;
      const tokenFingerprint = typeof event?.safePayloadSnapshot === "object" && event.safePayloadSnapshot && !Array.isArray(event.safePayloadSnapshot)
        ? (event.safePayloadSnapshot as Record<string, unknown>).recurringTokenFingerprint
        : null;
      const attemptReference = payment.successfulAttempt?.merchantReference;
      const invoiceBoundReference = !!invoice && (
        attemptReference === subscriptionPaystackMerchantReference(invoice.publicReference) ||
        // Preserve read-only application of historical attempts created before
        // the reference migration. Never generate a new legacy reference.
        attemptReference === invoice.publicReference
      );
      let verifiedAuthority: VerifiedAuthority | undefined;
      const authority = invoice?.contract.paymentAuthority;
      const verifyRecovery = fundingVerified && !payment.successWebhookEvent;
      if (invoice && (event || verifyRecovery) && invoiceBoundReference && authority?.mode === "PLATFORM_SCHEDULED_TOKEN" && invoice.status !== "PAID" && payment.status === "SUCCEEDED") {
        try {
          const priorSealed = authority.providerTokenReferenceEncrypted;
          if (!priorSealed) throw new Error("AUTHORIZATION_MISSING");
          const expected = openSubscriptionAuthorization(authority.publicReference, priorSealed);
          const { runtime } = resolvePaystackConfiguration();
          if (!runtime || expected.environment !== payment.successfulAttempt.providerEnvironment || expected.environment !== (runtime.environment === "production" ? "PRODUCTION" : "SANDBOX") ||
            (invoice.billingCycle.cycleNumber === 1 ? expected.kind !== "PENDING" : expected.kind !== "AUTHORIZED")) throw new Error("AUTHORIZATION_ENVIRONMENT_MISMATCH");
          const marker = parseReplacementMarker(payment.successfulAttempt.requestSnapshot);
          const replacement = marker && await replacementChangeForAttempt(database, marker, { contractId: invoice.contractId, invoiceId: invoice.id, authorityId: authority.id, authorityVersion: authority.version, cycleNumber: invoice.billingCycle.cycleNumber, periodStart: invoice.billingCycle.periodStart, payerUserId: invoice.payerUserId, total: invoice.total, currency: invoice.currency, dueAt: invoice.dueAt });
          if (marker && !replacement) throw new Error("CARD_REPLACEMENT_MISMATCH");
          const transaction = await new PaystackClient({ secretKey: runtime.secretKey }).verifyTransaction(attemptReference, AbortSignal.timeout(15_000));
          const newEmail = transaction.customer?.email;
          if (replacement && (!newEmail || !marker || replacementEmailHash(newEmail) !== marker.emailHash)) throw new Error("CARD_REPLACEMENT_EMAIL_MISMATCH");
          const verifiedExpected = replacement && newEmail ? { kind: "PENDING" as const, email: newEmail, environment: expected.environment } : expected;
          const credential = verifiedSubscriptionAuthorization({ reference: attemptReference, amountCents: payment.amount.mul(100).toNumber(), expected: verifiedExpected, transaction });
          verifiedAuthority = { priorSealed, sealed: sealSubscriptionAuthorization(authority.publicReference, credential), fingerprint: subscriptionAuthorizationFingerprint(authority.publicReference, credential), authorityId: authority.id, ...(replacement ? { replacementChangeId: replacement.id } : {}) };
        } catch {
          // Money remains ledger-confirmed; only subscription activation is held.
          await database.subscriptionReconciliationCase.upsert({ where: { caseKey: `subscription-payment:${paymentId}:AUTHORIZATION_VERIFICATION_REQUIRED` }, create: { publicReference: safeReference("subrec", paymentId + "_authorization"), caseKey: `subscription-payment:${paymentId}:AUTHORIZATION_VERIFICATION_REQUIRED`, paymentId, invoiceId: invoice.id, reason: "PROVIDER_EVENT_MISMATCH", priority: "HIGH", safeSummary: "Verified payment requires reusable card authorization verification." }, update: { lastObservedAt: new Date() } });
          throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Verified recurring authorization could not be established.", true);
        }
      }
      const providerEvent = invoice && (event || verifyRecovery) && invoiceBoundReference && payment.successfulAttempt?.providerReference
        ? {
            merchantInvoiceReference: event?.merchantReference ?? attemptReference,
            preparedInvoiceReference: attemptReference,
            providerPaymentReference: payment.successfulAttempt.providerReference,
            previousProviderPaymentReference: invoice.status === "PAID" ? payment.successfulAttempt.providerReference : null,
            providerTokenFingerprint: verifiedAuthority?.fingerprint ?? (authority?.mode === "PLATFORM_SCHEDULED_TOKEN" && invoice.status === "PAID" ? authority.providerTokenFingerprint : typeof tokenFingerprint === "string" ? tokenFingerprint : null),
            expectedTokenFingerprint: verifiedAuthority?.replacementChangeId ? verifiedAuthority.fingerprint : invoice.contract.paymentAuthority?.providerTokenFingerprint ?? null,
            amount: payment.amount.toFixed(2), invoiceAmount: invoice.total.toFixed(2), currency: payment.currency, invoiceCurrency: invoice.currency,
            providerEnvironment: event?.environment ?? payment.successfulAttempt.providerEnvironment, preparedEnvironment: payment.successfulAttempt.providerEnvironment,
            cycleNumber: invoice.billingCycle.cycleNumber, invoiceStatus: invoice.status,
          } as const
        : undefined;
      return { id: payment.id, subjectType: payment.subjectType, userId: payment.userId, orderId: payment.orderId, marketplaceCheckoutId: payment.marketplaceCheckoutId, marketplaceOrderId: payment.marketplaceOrderId, subscriptionInvoiceId: payment.subscriptionInvoiceId, subscriptionInvoicePayerUserId: invoice?.payerUserId ?? null, status: payment.status, ...(providerEvent ? { providerEvent } : {}), ...(verifiedAuthority ? { verifiedAuthority } : {}) };
    },
    async settleAndActivatePaidInvoice({ paymentId, invoiceId, operationId, verifiedAuthority }) {
      return database.$transaction(async (tx: any) => {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} FOR UPDATE`);
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionInvoice" WHERE "id" = ${invoiceId} FOR UPDATE`);
        const lockedInvoice = await tx.subscriptionInvoice.findUnique({ where: { id: invoiceId }, select: { billingCycleId: true, contractId: true } });
        if (!lockedInvoice) return { outcome: "RECONCILIATION_REQUIRED" as const };
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionBillingCycle" WHERE "id" = ${lockedInvoice.billingCycleId} FOR UPDATE`);
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionContract" WHERE "id" = ${lockedInvoice.contractId} FOR UPDATE`);
        const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: subscriptionReceiptInclude });
        const invoice = await tx.subscriptionInvoice.findUnique({ where: { id: invoiceId }, include: { contract: { include: { paymentAuthority: true } }, billingCycle: true } });
        if (!payment || !invoice || payment.status !== "SUCCEEDED" || !payment.successLedgerJournalId || payment.subjectType !== "SUBSCRIPTION_INVOICE" || payment.subscriptionInvoiceId !== invoice.id || payment.userId !== invoice.payerUserId || payment.amount.toFixed(2) !== invoice.total.toFixed(2)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const tokenFingerprint = payment.successWebhookEvent?.safePayloadSnapshot && typeof payment.successWebhookEvent.safePayloadSnapshot === "object" && !Array.isArray(payment.successWebhookEvent.safePayloadSnapshot)
          ? (payment.successWebhookEvent.safePayloadSnapshot as Record<string, unknown>).recurringTokenFingerprint
          : null;
        const authority = invoice.contract.paymentAuthority;
        if (!verifiedSubscriptionFunding(payment, authority?.mode)) {
          return { outcome: "RECONCILIATION_REQUIRED" as const };
        }
        if (authority?.mode !== "PLATFORM_SCHEDULED_TOKEN" && authority?.providerTokenFingerprint && authority.providerTokenFingerprint !== tokenFingerprint) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const existingSettlement = await tx.subscriptionInvoiceSettlement.findUnique({ where: { invoiceId: invoice.id } });
        if (existingSettlement && (existingSettlement.status !== "SETTLED" || existingSettlement.paymentId !== payment.id || existingSettlement.billingCycleId !== invoice.billingCycleId)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (invoice.status === "PAID" && invoice.billingCycle.status === "PAID" && existingSettlement) return { outcome: "DUPLICATE" as const };
        if (invoice.status !== "ISSUED" || !["PENDING_PROVIDER_AUTHORIZATION", "PENDING_INITIAL_PAYMENT", "ACTIVE", "GRACE", "PAST_DUE"].includes(invoice.contract.status)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        // Never reactivate a paused, cancelled, or reconciliation-held
        // payment authority from a delayed successful charge.
        if (!authority || authority.provider !== "PAYSTACK" || !["PENDING", "ACTIVE"].includes(authority.status)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const marker = parseReplacementMarker(payment.successfulAttempt?.requestSnapshot);
        const cardReplacement = marker && await replacementChangeForAttempt(tx, marker, { contractId: invoice.contractId, invoiceId: invoice.id, authorityId: authority.id, authorityVersion: authority.version, cycleNumber: invoice.billingCycle.cycleNumber, periodStart: invoice.billingCycle.periodStart, payerUserId: invoice.payerUserId, total: invoice.total, currency: invoice.currency, dueAt: invoice.dueAt });
        const pendingCardReplacement = await tx.subscriptionContractChange.findFirst({ where: { contractId: invoice.contractId, changeType: "PAYMENT_AUTHORITY_CHANGE", status: "SCHEDULED", effectiveAt: invoice.billingCycle.periodStart }, select: { id: true } });
        if ((marker && !cardReplacement) || (pendingCardReplacement && pendingCardReplacement.id !== cardReplacement?.id) || verifiedAuthority?.replacementChangeId !== (cardReplacement?.id ?? undefined) || (cardReplacement && invoice.billingCycle.periodEnd <= new Date())) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (authority.mode === "PLATFORM_SCHEDULED_TOKEN" && (!verifiedAuthority || verifiedAuthority.authorityId !== authority.id || verifiedAuthority.priorSealed !== authority.providerTokenReferenceEncrypted ||
          (!cardReplacement && authority.providerTokenFingerprint && authority.providerTokenFingerprint !== verifiedAuthority.fingerprint))) return { outcome: "RECONCILIATION_REQUIRED" as const };
        const replacement = await scheduledPlanForPeriod(tx, invoice.contractId, invoice.billingCycle.periodStart);
        if (replacement && !invoiceMatchesScheduledPlan(invoice, replacement)) return { outcome: "RECONCILIATION_REQUIRED" as const };
        if (!existingSettlement) {
          const accounts = await tx.ledgerAccount.findMany({ where: { wallet: { ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR", status: "ACTIVE" }, code: { in: ["PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", "PLATFORM-SUBSCRIPTION-DEFERRED-REVENUE-ZAR", "PLATFORM-SUBSCRIPTION-TAX-PAYABLE-ZAR"] }, currency: "ZAR", status: "ACTIVE" }, select: { id: true, code: true, purpose: true, category: true } });
          const held = accounts.find((account: any) => account.code === "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR" && account.purpose === "HELD" && account.category === "LIABILITY");
          const deferred = accounts.find((account: any) => account.code === "PLATFORM-SUBSCRIPTION-DEFERRED-REVENUE-ZAR" && account.purpose === "SUBSCRIPTION_DEFERRED_REVENUE" && account.category === "LIABILITY");
          const tax = accounts.find((account: any) => account.code === "PLATFORM-SUBSCRIPTION-TAX-PAYABLE-ZAR" && account.purpose === "SUBSCRIPTION_TAX_PAYABLE" && account.category === "LIABILITY");
          const taxAmount = invoice.taxAmount.toFixed(2); const netAmount = invoice.subtotal.toFixed(2);
          if (!held || !deferred || (taxAmount !== "0.00" && !tax)) return { outcome: "RECONCILIATION_REQUIRED" as const };
          const journal = await postLedgerJournalWithinTransaction(tx, subscriptionInvoiceSettlementPosting({ invoiceReference: invoice.publicReference, paymentReference: payment.publicReference, amount: invoice.total.toFixed(2), netAmount, taxAmount, customerFundsHeldAccountId: held.id, deferredRevenueAccountId: deferred.id, ...(tax ? { taxPayableAccountId: tax.id } : {}) }));
          await tx.subscriptionInvoiceSettlement.create({ data: { publicReference: safeReference("subsettle", invoice.id), invoiceId: invoice.id, billingCycleId: invoice.billingCycleId, paymentId: payment.id, status: "SETTLED", currency: "ZAR", settledAmount: invoice.total, taxAmount: invoice.taxAmount, netAmount: invoice.subtotal, ledgerJournalId: journal.id, operationId: `subscription-settlement:${payment.id}`, safeEvidence: { paymentReference: payment.publicReference, invoiceReference: invoice.publicReference, journalReference: journal.reference, settledFrom: "PLATFORM_CUSTOMER_FUNDS_HELD_ZAR" } } });
        }
        // All prerequisite checks and the canonical settlement have succeeded.
        // Applying the token fingerprint must be part of that same atomic unit.
        if (authority.mode === "PLATFORM_SCHEDULED_TOKEN" && verifiedAuthority) {
          await tx.subscriptionPaymentAuthority.update({ where: { id: authority.id }, data: { providerTokenReferenceEncrypted: verifiedAuthority.sealed, providerTokenFingerprint: verifiedAuthority.fingerprint, providerTokenRotatedAt: new Date(), status: "ACTIVE", authorisedAt: authority.authorisedAt ?? new Date(), version: { increment: 1 } } });
          if (cardReplacement) await tx.subscriptionContractChange.update({ where: { id: cardReplacement.id }, data: { status: "APPLIED", appliedAt: new Date() } });
        } else if (!authority.providerTokenFingerprint && typeof tokenFingerprint === "string") {
          await tx.subscriptionPaymentAuthority.update({ where: { id: authority.id }, data: { providerTokenFingerprint: tokenFingerprint, providerTokenRotatedAt: new Date(), status: "ACTIVE", authorisedAt: authority.authorisedAt ?? new Date(), version: { increment: 1 } } });
        }
        await tx.subscriptionRenewalApplication.upsert({ where: { paymentId: payment.id }, create: { publicReference: safeReference("subapply", payment.id), invoiceId: invoice.id, paymentId: payment.id, operationId, classification: invoice.billingCycle.cycleNumber === 1 ? "INITIAL_PAYMENT" : "RENEWAL_PAYMENT", safeEvidence: { invoiceReference: invoice.publicReference, paymentReference: payment.publicReference, cycleNumber: invoice.billingCycle.cycleNumber } }, update: {} });
        const now = new Date();
        await tx.subscriptionInvoice.update({ where: { id: invoice.id }, data: { status: "PAID", paidAt: now } });
        await tx.subscriptionBillingCycle.update({ where: { id: invoice.billingCycleId }, data: { status: "PAID", amountPaid: invoice.total, paidAt: now, completedAt: now } });
        await tx.subscriptionContract.update({ where: { id: invoice.contractId }, data: { status: "ACTIVE", startedAt: invoice.contract.startedAt ?? now, currentPeriodStart: invoice.billingCycle.periodStart, currentPeriodEnd: invoice.billingCycle.periodEnd, paidThroughAt: invoice.billingCycle.periodEnd, version: { increment: 1 }, ...(replacement ? {
          planVersionId: replacement.plan.id, contractedPrice: replacement.terms.total, taxTreatment: replacement.plan.taxTreatment, includedTaxAmount: replacement.plan.includedTaxAmount,
          commercialFingerprint: replacement.change.commercialFingerprint,
          termSnapshot: { ...invoice.contract.termSnapshot, plan: replacement.terms.plan, benefits: replacement.terms.benefits, policies: { ...invoice.contract.termSnapshot?.policies, ...replacement.terms.policies } },
        } : {}) } });
        if (replacement) await tx.subscriptionContractChange.update({ where: { id: replacement.change.id }, data: { status: "APPLIED", appliedAt: now } });
        const benefits = await tx.subscriptionBenefitDefinition.findMany({ where: { planVersionId: replacement?.plan.id ?? invoice.contract.planVersionId } });
        for (const benefit of benefits) {
          await tx.subscriptionEntitlementGrant.upsert({ where: { billingCycleId_benefitDefinitionId: { billingCycleId: invoice.billingCycleId, benefitDefinitionId: benefit.id } }, create: { publicReference: safeReference("subgrant", `${invoice.id}_${benefit.id}`), contractId: invoice.contractId, billingCycleId: invoice.billingCycleId, benefitDefinitionId: benefit.id, subjectType: invoice.contract.subjectType, customerUserId: invoice.contract.customerUserId, storeId: invoice.contract.storeId, status: "ACTIVE", valueType: benefit.valueType, originalAmount: benefit.amount, remainingAmount: benefit.amount, originalQuantity: benefit.quantity, remainingQuantity: benefit.quantity, effectiveFrom: invoice.billingCycle.periodStart, effectiveUntil: invoice.billingCycle.periodEnd, sourceVersion: benefit.sourceVersion }, update: {} });
        }
        await tx.subscriptionRevenueRecognitionSchedule.upsert({ where: { invoiceId: invoice.id }, create: { publicReference: safeReference("subrev", invoice.id), invoiceId: invoice.id, billingCycleId: invoice.billingCycleId, currency: "ZAR", netAmount: invoice.subtotal, recognizedAmount: "0.00", serviceStart: invoice.billingCycle.periodStart, serviceEnd: invoice.billingCycle.periodEnd, status: "ACTIVE", policyVersion: "subscription-revenue-straight-line-v1" }, update: {} });
        const firstCycle = invoice.billingCycle.cycleNumber === 1 ? invoice.billingCycle : await tx.subscriptionBillingCycle.findUniqueOrThrow({ where: { contractId_cycleNumber: { contractId: invoice.contractId, cycleNumber: 1 } }, select: { periodStart: true } });
        const nextStart = invoice.billingCycle.periodEnd;
        const nextEnd = nextMonthlyBillingBoundary(nextStart, firstCycle.periodStart.getUTCDate());
        const nextReplacement = await scheduledPlanForPeriod(tx, invoice.contractId, nextStart);
        const nextTerms = nextReplacement?.terms;
        const nextTotal = nextTerms?.total ?? invoice.total;
        const nextTax = nextTerms?.taxAmount ?? invoice.taxAmount;
        const nextCycle = await tx.subscriptionBillingCycle.upsert({ where: { contractId_cycleNumber: { contractId: invoice.contractId, cycleNumber: invoice.billingCycle.cycleNumber + 1 } }, create: { publicReference: safeReference("subcyc", `${invoice.contractId}_${invoice.billingCycle.cycleNumber + 1}`), contractId: invoice.contractId, cycleNumber: invoice.billingCycle.cycleNumber + 1, periodStart: nextStart, periodEnd: nextEnd, billingDate: nextStart, status: "SCHEDULED", currency: "ZAR", amountDue: nextTotal, amountPaid: "0.00" }, update: {} });
        // Reserve the invoice from the immutable paid invoice, not today's
        // editable plan. The renewal worker must never invent a fee or create
        // a second invoice for the same cycle; the unique cycle key is the fence.
        if (nextCycle.status !== "SCHEDULED" || nextCycle.periodStart.getTime() !== nextStart.getTime() || nextCycle.periodEnd.getTime() !== nextEnd.getTime() || !new Prisma.Decimal(nextCycle.amountDue).equals(nextTotal)) {
          throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "The existing next billing cycle differs from the paid contract.");
        }
        const nextInvoice = await tx.subscriptionInvoice.upsert({
          where: { billingCycleId: nextCycle.id },
          create: {
            publicReference: safeReference("subinv", nextCycle.id),
            invoiceNumber: safeReference("INV", nextCycle.id),
            contractId: invoice.contractId,
            billingCycleId: nextCycle.id,
            payerUserId: invoice.payerUserId,
            status: "ISSUED",
            currency: invoice.currency,
            subtotal: nextTerms?.subtotal ?? invoice.subtotal,
            taxAmount: nextTax,
            total: nextTotal,
            planSnapshot: nextTerms?.plan ?? invoice.planSnapshot,
            benefitSnapshot: nextTerms?.benefits ?? invoice.benefitSnapshot,
            supplierSnapshot: invoice.supplierSnapshot,
            legalDocumentVersion: nextTerms?.policies.legal ?? invoice.legalDocumentVersion,
            issuedAt: now,
            dueAt: nextCycle.billingDate,
          },
          update: {},
        });
        if (nextInvoice.status !== "ISSUED" || nextInvoice.payerUserId !== invoice.payerUserId || nextInvoice.currency !== invoice.currency || !new Prisma.Decimal(nextInvoice.total).equals(nextTotal) || !new Prisma.Decimal(nextInvoice.taxAmount).equals(nextTax) || (nextReplacement && !invoiceMatchesScheduledPlan(nextInvoice, nextReplacement)) || nextInvoice.dueAt.getTime() !== nextCycle.billingDate.getTime()) {
          throw new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "The existing next invoice differs from the paid contract.");
        }
        await tx.subscriptionRenewalJob.upsert({ where: { billingCycleId: nextCycle.id }, create: { publicReference: safeReference("subrenew", nextCycle.id), contractId: invoice.contractId, billingCycleId: nextCycle.id, status: "PENDING", operationId: `subscription-renewal:${nextCycle.id}`, requestHash: `cycle:${nextCycle.id}`, attemptCount: 0, nextAttemptAt: nextStart }, update: {} });
        await tx.subscriptionRenewalJob.updateMany({ where: { billingCycleId: invoice.billingCycleId, status: { not: "COMPLETED" } }, data: { status: "COMPLETED", completedAt: now } });
        await tx.subscriptionContractStatusHistory.upsert({ where: { contractId_operationId: { contractId: invoice.contractId, operationId } }, create: { contractId: invoice.contractId, fromStatus: invoice.contract.status, toStatus: "ACTIVE", actorType: "PROVIDER", operationId, safeMetadata: { paymentReference: payment.publicReference, invoiceReference: invoice.publicReference } }, update: {} });
        await tx.subscriptionEventIntent.upsert({ where: { contractId_type_operationId: { contractId: invoice.contractId, type: "SUBSCRIPTION_ACTIVATED", operationId } }, create: { publicReference: safeReference("subevt", operationId), contractId: invoice.contractId, type: "SUBSCRIPTION_ACTIVATED", operationId, safePayload: { invoiceReference: invoice.publicReference } }, update: {} });
        return { outcome: "ACTIVATED" as const };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },
    async openApplicationReconciliation({ paymentId, invoiceId, reason }) {
      await database.subscriptionReconciliationCase.upsert({ where: { caseKey: `subscription-payment:${paymentId}:${reason}` }, create: { publicReference: safeReference("subrec", `${paymentId}_${reason}`), caseKey: `subscription-payment:${paymentId}:${reason}`, paymentId, invoiceId, reason: ["PROVIDER_EVENT_MISSING", "PROVIDER_TOKEN_MISMATCH", "PROVIDER_EVENT_MISMATCH", "APPLICATION_FAILURE", "PAYMENT_SUCCEEDED_CONTRACT_INACTIVE"].includes(reason) ? reason : "APPLICATION_FAILURE", priority: "CRITICAL", safeSummary: "Verified subscription payment could not be coherently applied." }, update: { lastObservedAt: new Date() } });
    },
  });
}

export async function onVerifiedSubscriptionPaymentSucceededInProduction(paymentId: string): Promise<void> {
  await onVerifiedSubscriptionPaymentSucceeded(createPrismaSubscriptionPaymentSuccessHookRepository(), paymentId);
}
