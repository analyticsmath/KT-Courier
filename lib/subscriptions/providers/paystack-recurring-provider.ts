import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { readGovernedCommercialLaunchScope } from "@/lib/governance/commercial-scope";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import { PaystackClient, validatePaystackAuthorizationUrl } from "@/lib/payments/providers/paystack/paystack-client";
import { SubscriptionError } from "../errors";
import { assertSubscriptionsGovernedReady } from "../production-lock";
import { openSubscriptionAuthorization, sealSubscriptionAuthorization, subscriptionAuthorizationFingerprint } from "./paystack-authorization-vault";
import type { RecurringPaymentProvider, SubscriptionProviderStatus } from "./recurring-payment-provider";

const invalid = () => new SubscriptionError("SUBSCRIPTION_PROVIDER_PROTOCOL_INVALID", "The prepared subscription payment does not match its authorized billing scope.");
const uncertain = () => new SubscriptionError("SUBSCRIPTION_RECONCILIATION_REQUIRED", "Subscription payment preparation requires verification before another attempt.");

export async function runtimeForCharge() {
  await assertSubscriptionsGovernedReady("RECURRING_CHARGE");
  const [activation, scope] = await Promise.all([evaluateLiveCommerceActivation(), readGovernedCommercialLaunchScope()]);
  const { runtime } = resolvePaystackConfiguration();
  if (!runtime || !activation.publicCheckoutExposed || !scope.readAvailable || !scope.approved ||
    scope.excludedCapabilities.includes("SUBSCRIPTIONS") || activation.launchScopeVersion !== scope.version ||
    (activation.runtime === "production" && runtime.environment !== "production")) throw invalid();
  return runtime;
}
const cents = (amount: Prisma.Decimal) => {
  const value = amount.mul(100);
  if (!value.isInteger() || value.lte(0) || !Number.isSafeInteger(value.toNumber())) throw invalid();
  return value.toNumber();
};

export function createPaystackRecurringProvider(database = prisma): RecurringPaymentProvider {
  async function localStatus(reference: string): Promise<{ status: SubscriptionProviderStatus; safeEvidence: Record<string, string> }> {
    const authority = await database.subscriptionPaymentAuthority.findUnique({ where: { publicReference: reference } });
    if (!authority || authority.mode !== "PLATFORM_SCHEDULED_TOKEN" || authority.provider !== "PAYSTACK") return { status: "UNKNOWN", safeEvidence: { reason: "UNSUPPORTED_AUTHORITY" } };
    const status = (["PENDING", "ACTIVE", "PAUSED", "CANCELLED"] as const).find(s => s === authority.status) ?? "UNKNOWN";
    if (status === "ACTIVE" || status === "PAUSED") {
      try {
        const token = openSubscriptionAuthorization(reference, authority.providerTokenReferenceEncrypted ?? "");
        if (token.kind !== "AUTHORIZED" || subscriptionAuthorizationFingerprint(reference, token) !== authority.providerTokenFingerprint) throw invalid();
      } catch { return { status: "UNKNOWN", safeEvidence: { reason: "LOCAL_AUTHORITY_VAULT_INVALID" } }; }
    }
    return { status, safeEvidence: { source: "LOCAL_SCHEDULED_AUTHORITY" } };
  }
  return {
    code: "PAYSTACK",
    async createAuthorization(input) {
      const runtime = await runtimeForCharge();
      const env = runtime.environment === "production" ? "PRODUCTION" : "SANDBOX";
      const attempt = await database.paymentAttempt.findUnique({ where: { merchantReference: input.paymentReference }, include: { payment: { include: { subscriptionInvoice: { include: { billingCycle: true, contract: { include: { paymentAuthority: true } } } } } } } });
      const invoice = attempt?.payment.subscriptionInvoice;
      const authority = invoice?.contract.paymentAuthority;
      if (!attempt || !invoice || !authority || invoice.contract.publicReference !== input.contractReference ||
        invoice.payerUserId !== input.payerReference || attempt.payment.userId !== input.payerReference ||
        attempt.payment.creationIdempotencyKey !== input.operationId ||
        invoice.billingCycle.cycleNumber !== 1 || invoice.status !== "ISSUED" || authority.mode !== "PLATFORM_SCHEDULED_TOKEN" ||
        authority.status !== "PENDING" || attempt.provider !== "PAYSTACK" || attempt.providerEnvironment !== env ||
        attempt.currency !== input.currency || !attempt.amount.equals(input.amount) || !invoice.total.equals(attempt.amount)) throw invalid();
      if (attempt.status === "REQUIRES_ACTION" && attempt.redirectUrl) return { action: { type: "REDIRECT_GET", url: validatePaystackAuthorizationUrl(attempt.redirectUrl), expiresAt: attempt.expiresAt?.toISOString() ?? null }, safeEvidence: { reference: attempt.merchantReference, source: "PREPARED_REDIRECT" } };
      if (attempt.status !== "REQUESTING") throw uncertain();
      const pending = sealSubscriptionAuthorization(authority.publicReference, { kind: "PENDING", email: input.payerEmail, environment: env });
      // Durable fence before any provider request: ambiguous calls are never repeated.
      const reserved = await database.subscriptionPaymentAuthority.updateMany({ where: { id: authority.id, version: authority.version, status: "PENDING", providerTokenReferenceEncrypted: null }, data: { providerTokenReferenceEncrypted: pending, version: { increment: 1 } } });
      if (!reserved.count) throw uncertain();
      const callback = new URL(invoice.contract.storeId ? "/store/subscription/billing" : "/membership/checkout", runtime.appOrigin).toString();
      let response;
      try {
        response = await new PaystackClient({ secretKey: runtime.secretKey }).initializeTransaction({ email: input.payerEmail, amountCents: cents(attempt.amount), reference: attempt.merchantReference, callbackUrl: callback, channels: ["card"] }, AbortSignal.timeout(15_000));
      } catch { throw uncertain(); }
      await database.paymentAttempt.updateMany({ where: { id: attempt.id, status: "REQUESTING" }, data: { status: "REQUIRES_ACTION", redirectUrl: response.authorization_url, checkoutActionType: "REDIRECT_GET", checkoutPreparedAt: new Date(), version: { increment: 1 } } });
      return { action: { type: "REDIRECT_GET", url: response.authorization_url, expiresAt: null }, safeEvidence: { reference: attempt.merchantReference, source: "PAYSTACK_HOSTED_CARD" } };
    },
    async chargeBillingCycle(input) {
      const runtime = await runtimeForCharge();
      const env = runtime.environment === "production" ? "PRODUCTION" : "SANDBOX";
      const dispatch = await database.$transaction(async tx => {
        const invoice = await tx.subscriptionInvoice.findUnique({ where: { publicReference: input.invoiceReference }, include: { billingCycle: { include: { renewalJob: true } }, contract: { include: { paymentAuthority: true } }, payment: { include: { attempts: true } } } });
        const authority = invoice?.contract.paymentAuthority;
        const attempt = invoice?.payment?.attempts[0];
        const job = invoice?.billingCycle.renewalJob;
        if (!invoice || !authority || !attempt || !job || !invoice.payment || invoice.payment.attempts.length !== 1 ||
          authority.publicReference !== input.authorityReference || authority.mode !== "PLATFORM_SCHEDULED_TOKEN" ||
          authority.status !== "ACTIVE" || !authority.providerTokenReferenceEncrypted || !authority.providerTokenFingerprint ||
          !["ACTIVE", "GRACE", "PAST_DUE"].includes(invoice.contract.status) ||
          invoice.contract.cancellationScheduledAt || invoice.billingCycle.cycleNumber < 2 ||
          invoice.billingCycle.billingDate > new Date() || invoice.status !== "ISSUED" ||
          invoice.billingCycle.status !== "PAYMENT_PENDING" || invoice.payment.publicReference !== input.paymentReference ||
          invoice.payment.status !== "PROVIDER_PENDING" || job.operationId !== input.operationId ||
          attempt.status !== "REQUESTING" || attempt.requestSnapshot && typeof attempt.requestSnapshot === "object" && !Array.isArray(attempt.requestSnapshot) && attempt.requestSnapshot.type === "SUBSCRIPTION_CARD_REPLACEMENT" || attempt.providerEnvironment !== env || input.currency !== "ZAR" ||
          !attempt.amount.equals(input.amount) || !invoice.total.equals(attempt.amount)) throw invalid();
        const token = openSubscriptionAuthorization(authority.publicReference, authority.providerTokenReferenceEncrypted);
        if (token.kind !== "AUTHORIZED" || token.environment !== env || subscriptionAuthorizationFingerprint(authority.publicReference, token) !== authority.providerTokenFingerprint) throw invalid();
        // Job fencing is the authorization to submit exactly once; even a crash
        // after the commit must be recovered by verification, not re-debiting.
        const changed = await tx.subscriptionRenewalJob.updateMany({ where: { id: job.id, status: "PAYMENT_PENDING", attemptCount: 0, contract: { status: { in: ["ACTIVE", "GRACE", "PAST_DUE"] }, cancellationScheduledAt: null, changes: { none: { changeType: "PAYMENT_AUTHORITY_CHANGE", status: "SCHEDULED" } } } }, data: { status: "PROCESSING", attemptCount: 1 } });
        if (!changed.count) throw uncertain();
        return { jobId: job.id, attemptId: attempt.id, reference: attempt.merchantReference, amount: cents(attempt.amount), token, invoiceId: invoice.id, contractId: invoice.contractId, billingCycleId: invoice.billingCycleId };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      let result: Awaited<ReturnType<PaystackClient["chargeReusableAuthorization"]>>;
      try {
        result = await new PaystackClient({ secretKey: runtime.secretKey }).chargeReusableAuthorization({ authorizationCode: dispatch.token.authorizationCode, email: dispatch.token.email, amountCents: dispatch.amount, reference: dispatch.reference, expectedEnvironment: env }, AbortSignal.timeout(15_000));
      } catch { result = { status: "UNKNOWN", safeEvidence: { reason: "RECURRING_PROVIDER_OUTCOME_UNKNOWN" } }; }
      await database.$transaction(async tx => {
        const changed = await tx.subscriptionRenewalJob.updateMany({ where: { id: dispatch.jobId, status: "PROCESSING" }, data: { status: result.status === "PENDING" ? "PAYMENT_PENDING" : "RECONCILIATION_REQUIRED", lastSafeError: result.status === "PENDING" ? null : result.safeEvidence.reason } });
        if (!changed.count) return; // A verified webhook may have completed it.
        await tx.paymentAttempt.updateMany({ where: { id: dispatch.attemptId, status: "REQUESTING" }, data: { status: result.status === "PENDING" ? "PROCESSING" : "UNKNOWN", version: { increment: 1 } } });
        if (result.status !== "PENDING") await tx.subscriptionReconciliationCase.upsert({ where: { caseKey: "subscription-renewal-dispatch:" + dispatch.jobId }, create: { publicReference: "subrec_dispatch_" + dispatch.jobId, caseKey: "subscription-renewal-dispatch:" + dispatch.jobId, contractId: dispatch.contractId, billingCycleId: dispatch.billingCycleId, invoiceId: dispatch.invoiceId, reason: "APPLICATION_FAILURE", priority: "HIGH", safeSummary: "Recurring payment requires verification. The debit will not be repeated." }, update: { lastObservedAt: new Date() } });
      });
      return result;
    },
    async fetchStatus(input) { return localStatus(input.authorityReference); },
    async createOrUpdateSubscription(input) { return localStatus(input.authorityReference); },
    async pause(input) {
      await database.subscriptionPaymentAuthority.updateMany({ where: { publicReference: input.authorityReference, provider: "PAYSTACK", mode: "PLATFORM_SCHEDULED_TOKEN", status: "ACTIVE" }, data: { status: "PAUSED", pausedAt: new Date(), version: { increment: 1 } } });
      return localStatus(input.authorityReference);
    },
    async resume(input) {
      await runtimeForCharge();
      const verified = await localStatus(input.authorityReference);
      if (verified.status !== "PAUSED") return verified;
      await database.subscriptionPaymentAuthority.updateMany({ where: { publicReference: input.authorityReference, provider: "PAYSTACK", mode: "PLATFORM_SCHEDULED_TOKEN", status: "PAUSED", contract: { status: { in: ["ACTIVE", "GRACE", "PAST_DUE", "PAUSED"] }, cancellationScheduledAt: null } }, data: { status: "ACTIVE", pausedAt: null, version: { increment: 1 } } });
      return localStatus(input.authorityReference);
    },
    async cancel(input) {
      await database.subscriptionPaymentAuthority.updateMany({ where: { publicReference: input.authorityReference, provider: "PAYSTACK", mode: "PLATFORM_SCHEDULED_TOKEN", contract: { status: { in: ["CANCELLATION_SCHEDULED", "CANCELLED"] } }, status: { not: "CANCELLED" } }, data: { status: "CANCELLED", cancelledAt: new Date(), providerTokenReferenceEncrypted: null, version: { increment: 1 } } });
      return localStatus(input.authorityReference);
    },
  };
}
