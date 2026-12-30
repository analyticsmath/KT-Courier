import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { PaymentSubjectType, PaymentWebhookEvent, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { PaymentError } from "@/lib/payments/errors";
import { withPaymentDatabaseRetry } from "@/lib/payments/retry";
import { verifyPaystackSignature, verifyPaystackWebhookSecretSignature } from "@/lib/payments/providers/paystack/paystack-signature";
import { PaystackClient, zarToSubunitCents } from "@/lib/payments/providers/paystack/paystack-client";
import { isPaystackReceiptEnvironmentBound, paystackCredentialEnvironment } from "@/lib/payments/providers/paystack/paystack-environment-policy";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { projectPaystackWebhookSnapshot } from "@/lib/payments/providers/paystack/paystack-webhook-snapshot";
import { resolvePaystackStoredEventSecretKey, resolvePaystackWebhookSecretKey } from "@/lib/payments/providers/paystack/paystack-config";
import { buildPaystackReceiptPosting } from "@/lib/payments/providers/paystack/paystack-ledger-posting-policy";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { activateDepositCashOnDeliveryWithinTransaction } from "@/lib/services/cash-on-delivery.service";
import { confirmVerifiedCourierOrderWithinTransaction } from "@/lib/services/courier-order-confirmation.service";
import {
  openPaymentReconciliationCaseWithinTransaction,
  resolvePaymentReconciliationCasesWithinTransaction,
} from "@/lib/services/payment-reconciliation.service";
import {
  sanitizeEvidenceSnapshot,
  openPaymentDispute,
  updatePaymentDisputeEvidence,
  resolvePaymentDispute,
} from "@/lib/services/payment-dispute.service";
import {
  handlePaystackTransferSuccess,
  handlePaystackTransferFailed,
  handlePaystackTransferReversed,
} from "@/lib/services/paystack-transfer-execution.service";
import { finalizeProviderRefundAttempt } from "@/lib/services/refund-provider-execution.service";
import { consumeWalletSpendWithinTransaction } from "@/lib/services/wallet-spending.service";
import { transitionOrderStatusInTx } from "@/lib/services/order-status.service";
import { isTerminalOrderStatus } from "@/lib/orders/order-state-machine";
import {
  cancelUncollectedCodObligationInTx,
  cancellationRequestHash,
  revokePendingDispatchOffersInTx,
  settlePaidOrderCancellationInTx,
  upsertParcelCancellationResolutionInTx,
} from "@/lib/orders/parcel-cancellation-coordinator.service";
import type {
  PaymentProviderEnvironment,
  PaymentReconciliationReasonCode,
} from "@/lib/payments/types";
import { consumeVerifiedPaymentEvents, reportVerifiedPaymentDispatchFailure } from "@/lib/payments/verified-payment-event-processor.service";
import {
  emitAdminAlertNonBlocking,
  recordAdminAlertIntentInTx,
  type AdminAlertEventInput,
} from "@/lib/notifications/admin-alert-dispatch.service";
import { describeCourierOrderPaymentSplitFromDb } from "@/lib/services/courier-payment-split-summary";
import { createQaPaystackClient, resolveQaAcceptanceLaneConfig, resolveQaPaystackWebhookSecrets } from "@/lib/qa-acceptance/config";
import { ensureQaPlatformSandboxAccountsInTx } from "@/lib/qa-acceptance/ledger";

import { VERIFIED_PAYMENT_EVENT_TYPE } from "@/lib/payments/verified-payment-work";
export { VERIFIED_PAYMENT_EVENT_TYPE };
export const VERIFIED_PAYMENT_EVENT_SCHEMA_VERSION = 1 as const;

export const PaystackChargeSuccessDataSchema = z.object({
  id: z.union([z.number(), z.string()]),
  domain: z.string().optional(),
  status: z.string(),
  reference: z.string().min(1),
  amount: z.number().int().positive(),
  currency: z.string(),
  gateway_response: z.string().optional(),
  paid_at: z.string().optional(),
  created_at: z.string().optional(),
  channel: z.string().optional(),
  fees: z.number().nullable().optional(),
  customer: z.object({
    id: z.union([z.number(), z.string()]).optional(),
    email: z.string().optional(),
    customer_code: z.string().optional(),
  }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const PaystackChargeSuccessPayloadSchema = z.object({
  event: z.literal("charge.success"),
  data: PaystackChargeSuccessDataSchema,
}).passthrough();

export const PaystackRefundDataSchema = z.object({
  id: z.union([z.number(), z.string()]),
  transaction_reference: z.string().optional(),
  reference: z.string().optional(),
  amount: z.number().int().optional(),
  currency: z.string().optional(),
  status: z.string(),
  refunded_by: z.string().optional(),
  refunded_at: z.string().optional(),
  description: z.string().optional(),
  merchant_note: z.string().optional(),
  deducted_amount: z.number().int().optional(),
}).passthrough();

export const PaystackRefundPayloadSchema = z.object({
  event: z.string().refine((val) => val.startsWith("refund."), { message: "Must be a refund event" }),
  data: PaystackRefundDataSchema,
}).passthrough();

export const PaystackGenericPayloadSchema = z.object({
  event: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const PaystackWebhookPayloadSchema = z.union([
  PaystackChargeSuccessPayloadSchema,
  PaystackRefundPayloadSchema,
  PaystackGenericPayloadSchema,
]);

export type PaystackChargeSuccessPayload = z.infer<typeof PaystackChargeSuccessPayloadSchema>;
export type PaystackRefundPayload = z.infer<typeof PaystackRefundPayloadSchema>;
export type PaystackGenericPayload = z.infer<typeof PaystackGenericPayloadSchema>;
export type PaystackWebhookPayload = PaystackChargeSuccessPayload | PaystackRefundPayload | PaystackGenericPayload;

export type IngestPaystackWebhookInput = Readonly<{
  rawBody: string | Buffer;
  signature: string | null;
  modernSignature?: string | null;
  modernWebhookSecrets?: readonly string[];
  sourceAddress?: string;
  secretKey?: string;
  environment?: PaymentProviderEnvironment;
}>;

export type IngestPaystackWebhookResult = Readonly<{
  received: true;
  duplicate: boolean;
  eventPublicReference: string;
  webhookEventId: string;
  event: string;
  rawRecord?: PaymentWebhookEvent;
  rawPayload?: PaystackWebhookPayload;
}>;

export type ApplyPaystackWebhookEventInput = Readonly<{
  webhookEventId?: string;
  webhookEventReference?: string;
  eventRecord?: Partial<PaymentWebhookEvent> | null;
  rawPayload?: PaystackWebhookPayload;
  secretKey?: string;
  clientOverride?: PaystackClient;
  sourceAddress?: string;
}>;

export type PaystackWebhookApplicationResult = Readonly<{
  outcome: "APPLIED" | "DUPLICATE" | "IGNORED_NON_CHARGE" | "RECONCILIATION_REQUIRED";
  eventPublicReference: string;
  ledgerJournalReference: string | null;
}>;

function eventReference(): string {
  return `pwe_${randomBytes(18).toString("base64url")}`;
}

function verifiedPaymentEventIdentity(paymentReference: string, webhookEventReference: string): string {
  return `payment-verified:${paymentReference}:${webhookEventReference}:v${VERIFIED_PAYMENT_EVENT_SCHEMA_VERSION}`;
}

function verifiedPaymentEventReference(identity: string): string {
  return `pve_${createHash("sha256").update(identity).digest("base64url").slice(0, 40)}`;
}

async function resolveVerifiedPaymentSubjectReference(
  tx: Prisma.TransactionClient,
  payment: { subjectType: string; orderId: string | null; marketplaceCheckoutId: string | null; subscriptionInvoiceId: string | null; managedMarketingRequestId?: string | null },
): Promise<string> {
  if (payment.subjectType === "COURIER_ORDER") {
    const order = payment.orderId ? await tx.order.findUnique({ where: { id: payment.orderId }, select: { orderNumber: true } }) : null;
    if (!order) throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Successful courier payment is missing its canonical order reference.");
    return order.orderNumber;
  }
  if (payment.subjectType === "MARKETPLACE_CHECKOUT") {
    const checkout = payment.marketplaceCheckoutId ? await tx.marketplaceCheckout.findUnique({ where: { id: payment.marketplaceCheckoutId }, select: { publicReference: true } }) : null;
    if (!checkout?.publicReference) throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Successful marketplace payment is missing its canonical checkout reference.");
    return checkout.publicReference;
  }
  if (payment.subjectType === "SUBSCRIPTION_INVOICE") {
    const invoice = payment.subscriptionInvoiceId ? await tx.subscriptionInvoice.findUnique({ where: { id: payment.subscriptionInvoiceId }, select: { publicReference: true } }) : null;
    if (!invoice?.publicReference) throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Successful subscription payment is missing its canonical invoice reference.");
    return invoice.publicReference;
  }
  if (payment.subjectType === "MANAGED_MARKETING_REQUEST") {
    const request = payment.managedMarketingRequestId ? await tx.managedMarketingRequest.findUnique({ where: { id: payment.managedMarketingRequestId }, select: { publicReference: true } }) : null;
    if (!request?.publicReference) throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Successful managed marketing payment is missing its canonical campaign reference.");
    return request.publicReference;
  }
  throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Successful payment has an unsupported subject.");
}

async function appendVerifiedPaymentEventWithinTransaction(
  tx: Prisma.TransactionClient,
  input: Readonly<{
    payment: { id: string; publicReference: string; subjectType: string; orderId: string | null; marketplaceCheckoutId: string | null; subscriptionInvoiceId: string | null; managedMarketingRequestId?: string | null; userId: string | null; amount: Prisma.Decimal; currency: string; successfulAttemptId: string | null; successWebhookEventId: string | null };
    attemptId: string;
    webhookEventId: string;
    webhookEventReference: string;
    verifiedAt: Date;
    verifyRecoveryBackfill?: boolean;
  }>,
): Promise<{ publicReference: string }> {
  if (!input.payment.successfulAttemptId || !input.payment.successWebhookEventId || input.payment.successfulAttemptId !== input.attemptId || input.payment.successWebhookEventId !== input.webhookEventId || input.payment.currency !== "ZAR" || input.payment.amount.lessThanOrEqualTo(0)) {
    throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Verified payment event evidence is not coherent.");
  }
  const subjectReference = await resolveVerifiedPaymentSubjectReference(tx, input.payment);
  const eventIdentity = verifiedPaymentEventIdentity(input.payment.publicReference, input.webhookEventReference);
  const eventStore = tx.paymentVerifiedEventIntent;
  const existing = await eventStore.findUnique({ where: { eventIdentity } });
  if (existing) {
    if (existing.paymentId !== input.payment.id || existing.successfulAttemptId !== input.attemptId || existing.webhookEventId !== input.webhookEventId || existing.amount.toFixed(2) !== input.payment.amount.toFixed(2) || existing.currency !== input.payment.currency) {
      throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Verified payment event identity conflicts with canonical evidence.");
    }
    return { publicReference: existing.publicReference };
  }
  const created = await eventStore.create({
    data: {
      publicReference: verifiedPaymentEventReference(eventIdentity),
      eventIdentity,
      eventType: VERIFIED_PAYMENT_EVENT_TYPE,
      paymentId: input.payment.id,
      successfulAttemptId: input.attemptId,
      webhookEventId: input.webhookEventId,
      paymentReference: input.payment.publicReference,
      subjectType: input.payment.subjectType as PaymentSubjectType,
      subjectReference,
      payerUserId: input.payment.userId,
      amount: input.payment.amount,
      currency: "ZAR",
      provider: "PAYSTACK",
      verifiedAt: input.verifiedAt,
      schemaVersion: VERIFIED_PAYMENT_EVENT_SCHEMA_VERSION,
    },
  });
  // A verified API receipt may already have queued the same customer notification.
  if (input.verifyRecoveryBackfill && await tx.notificationEventIntent.findUnique({
    where: { operationId: `payment-verify-recovery-notification:${input.payment.id}` },
    select: { id: true },
  })) return { publicReference: created.publicReference };
  await tx.notificationEventIntent.upsert({
    where: { operationId: `payment-verified-notification:${eventIdentity}` },
    update: {},
    create: {
      sourceAuthority: "PAYMENT",
      eventType: VERIFIED_PAYMENT_EVENT_TYPE,
      aggregateReference: input.payment.publicReference,
      operationId: `payment-verified-notification:${eventIdentity}`,
      safePayload: {
        paymentReference: input.payment.publicReference,
        subjectType: input.payment.subjectType,
        subjectReference,
        amount: input.payment.amount.toFixed(2),
        currency: "ZAR",
        provider: "PAYSTACK",
        verifiedPaymentEventReference: created.publicReference,
        schemaVersion: VERIFIED_PAYMENT_EVENT_SCHEMA_VERSION,
      },
    },
  });
  return { publicReference: created.publicReference };
}

export async function ingestPaystackWebhook(
  input: IngestPaystackWebhookInput,
): Promise<IngestPaystackWebhookResult> {
  let secretKey = input.secretKey ?? resolvePaystackWebhookSecretKey();
  const qaSecrets = resolveQaAcceptanceLaneConfig().eligible
    ? resolveQaPaystackWebhookSecrets()
    : [];
  const qaWhsecSecrets = qaSecrets.filter((candidate) => candidate.startsWith("whsec_"));
  const qaApiSecrets = qaSecrets.filter((candidate) => candidate.startsWith("sk_test_"));
  if (!secretKey && qaSecrets.length === 0) {
    throw new PaymentError("PAYSTACK_NOT_CONFIGURED", "Paystack secret key is not configured.");
  }

  let environment: PaymentProviderEnvironment = input.environment
    ?? (secretKey?.startsWith("sk_live_") ? "PRODUCTION" : "SANDBOX");
  let credentialVersion = secretKey?.startsWith("sk_live_") ? "live-v1" : "test-v1";

  // During signing-key migration, old events can carry only legacy HMAC.
  // When an explicitly configured signing secret and modern header both exist,
  // reject a bad modern signature even if the deprecated header is valid.
  const signingSecrets = [
    process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET,
    process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET_PREVIOUS,
  ].filter((value): value is string => typeof value === "string" && value.startsWith("whsec_"));
  const explicitModernSecrets = (input.modernWebhookSecrets ?? []).filter((value) =>
    value.startsWith("whsec_"),
  );
  const primaryModernSecrets = explicitModernSecrets.length
    ? explicitModernSecrets
    : input.environment === "SANDBOX" && qaWhsecSecrets.length > 0
      ? qaWhsecSecrets
      : signingSecrets;
  const verifyModern = Boolean(input.modernSignature && primaryModernSecrets.length);
  let signatureValid = secretKey
    ? (verifyModern
      ? verifyPaystackWebhookSecretSignature(input.rawBody, input.modernSignature, primaryModernSecrets)
      : verifyPaystackSignature(input.rawBody, input.signature, secretKey))
    : false;
  if (!signatureValid && qaSecrets.length > 0) {
    if (
      input.modernSignature &&
      qaWhsecSecrets.length > 0 &&
      verifyPaystackWebhookSecretSignature(input.rawBody, input.modernSignature, qaWhsecSecrets)
    ) {
      signatureValid = true;
      secretKey = qaApiSecrets[0] ?? secretKey;
      environment = "SANDBOX";
      credentialVersion = "test-v1";
    } else if (
      qaApiSecrets.length > 0 &&
      input.signature &&
      !(input.environment === "SANDBOX" && verifyModern)
    ) {
      for (const candidate of qaApiSecrets) {
        if (verifyPaystackSignature(input.rawBody, input.signature, candidate)) {
          signatureValid = true;
          secretKey = candidate;
          environment = "SANDBOX";
          credentialVersion = "test-v1";
          break;
        }
      }
    }
  }
  if (!signatureValid) {
    throw new PaymentError("PAYSTACK_SIGNATURE_INVALID", "Paystack signature verification failed.");
  }

  // 2. Parse payload safely using discriminated schemas
  let rawJson: unknown;
  try {
    const jsonText = typeof input.rawBody === "string"
      ? input.rawBody
      : new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody);
    rawJson = JSON.parse(jsonText);
  } catch {
    throw new PaymentError("PAYSTACK_CONFIGURATION_INVALID", "Paystack webhook payload could not be parsed as JSON.");
  }

  const parsed = PaystackWebhookPayloadSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new PaymentError("PAYSTACK_CONFIGURATION_INVALID", `Paystack webhook payload validation failed: ${parsed.error.message}`);
  }
  const payload = parsed.data;

  const dataRecord = (payload.data && typeof payload.data === "object") ? (payload.data as Record<string, unknown>) : undefined;
  const merchantRef = (dataRecord && typeof dataRecord.reference === "string")
    ? dataRecord.reference
    : (dataRecord && typeof dataRecord.transaction_reference === "string"
      ? dataRecord.transaction_reference
      : "unknown");

  const providerPaymentId = (dataRecord && "id" in dataRecord && dataRecord.id !== undefined && dataRecord.id !== null) ? String(dataRecord.id) : "unknown";
  const providerStatus = (dataRecord && typeof dataRecord.status === "string")
    ? dataRecord.status
    : payload.event;

  const entityId = providerPaymentId !== "unknown"
    ? providerPaymentId
    : (merchantRef !== "unknown" ? merchantRef : createHash("sha256").update(input.rawBody).digest("hex").slice(0, 16));
  const rawFingerprint = `paystack:${environment}:${payload.event}:${entityId}:${providerStatus}`;
  const eventFingerprint = createHash("sha256").update(rawFingerprint).digest("hex");

  const existing = await prisma.paymentWebhookEvent.findUnique({ where: { eventFingerprint } });
  if (existing) {
    return Object.freeze({
      received: true as const,
      duplicate: true,
      eventPublicReference: existing.publicReference,
      webhookEventId: existing.id,
      event: payload.event,
      rawRecord: existing,
      rawPayload: payload,
    });
  }

  const isCharge = payload.event === "charge.success";
  const sanitizedSnapshot = projectPaystackWebhookSnapshot(payload);

  // Fast ingestion persists only the bounded projection after authenticating the raw request.
  let eventRecord: PaymentWebhookEvent;
  try {
    eventRecord = await prisma.paymentWebhookEvent.upsert({
    where: { eventFingerprint },
    update: {},
    create: {
      publicReference: eventReference(),
      provider: "PAYSTACK",
      environment,
      eventFingerprint,
      merchantReference: merchantRef,
      providerPaymentId,
      providerStatus,
      normalizedStatus: isCharge ? "COMPLETE" : "UNKNOWN",
      processingStatus: "RECEIVED",
      attemptCount: 0,
      credentialVersion,
      sourceAddress: input.sourceAddress ?? "webhook",
      sourceAddressVerified: false,
      signatureVerified: true,
      merchantVerified: false,
      amountVerified: false,
      providerDataVerified: false,
      safePayloadSnapshot: sanitizedSnapshot as unknown as Prisma.InputJsonValue,
      unknownFieldCount: 0,
    },
    });
  } catch (error: unknown) {
    // Prisma's empty-update upsert can race into two INSERTs. A duplicate
    // receipt is acknowledged only after its committed durable row is read.
    if ((error as { code?: string }).code !== "P2002") throw error;
    const committed = await prisma.paymentWebhookEvent.findUnique({ where: { eventFingerprint } });
    if (!committed) throw error;
    eventRecord = committed;
  }

  const duplicate = eventRecord.processingStatus === "APPLIED" || eventRecord.processingStatus === "DUPLICATE";

  return Object.freeze({
    received: true as const,
    duplicate,
    eventPublicReference: eventRecord.publicReference,
    webhookEventId: eventRecord.id,
    event: payload.event,
    rawRecord: eventRecord,
    rawPayload: payload,
  });
}

export async function applyPaystackWebhookEvent(
  input: ApplyPaystackWebhookEventInput,
): Promise<PaystackWebhookApplicationResult> {
  let event: Partial<PaymentWebhookEvent> | null = input.eventRecord ?? null;
  if (!event) {
    event = input.webhookEventId
      ? await prisma.paymentWebhookEvent.findUnique({ where: { id: input.webhookEventId } })
      : input.webhookEventReference
        ? await prisma.paymentWebhookEvent.findUnique({ where: { publicReference: input.webhookEventReference } })
        : null;
  }

  const storedOrLiveSecret = event?.environment
    ? resolvePaystackStoredEventSecretKey(event.environment, event.signatureVerified === true)
    : resolvePaystackWebhookSecretKey();
  const qaFallbackSecret =
    !input.secretKey && !storedOrLiveSecret && event?.environment === "SANDBOX" && resolveQaAcceptanceLaneConfig().eligible
      ? (resolveQaPaystackWebhookSecrets().find((candidate) => candidate.startsWith("sk_test_")) ?? null)
      : null;
  const secretKey = input.secretKey ?? storedOrLiveSecret ?? qaFallbackSecret;
  if (!secretKey) throw new PaymentError("PAYSTACK_NOT_CONFIGURED", "Paystack credentials for this verified event environment are unavailable.");

  const effectiveClientOverride =
    input.clientOverride ??
    (qaFallbackSecret || (event?.environment === "SANDBOX" && !storedOrLiveSecret && resolveQaAcceptanceLaneConfig().eligible)
      ? createQaPaystackClient()
      : undefined);

  const payload = (input.rawPayload ?? (event?.safePayloadSnapshot as unknown as PaystackWebhookPayload)) as PaystackWebhookPayload | undefined;
  if (!payload || payload.event !== "charge.success" || !payload.data) {
    return Object.freeze({
      outcome: "IGNORED_NON_CHARGE",
      eventPublicReference: event?.publicReference ?? "unknown",
      ledgerJournalReference: null,
    });
  }

  const chargePayload = payload as PaystackChargeSuccessPayload;
  const { reference, amount: amountCents, currency, id: providerPaymentId } = chargePayload.data;
  const providerIdStr = String(providerPaymentId);
  // Application must resolve the same durable inbox identity as signed intake.
  // Reconstructing a second fingerprint attempts to reuse its unique public
  // reference and rolls back mismatch/reconciliation handling.
  const eventFingerprint = event?.eventFingerprint ?? createHash("sha256")
    .update(`paystack:${event?.environment ?? paystackCredentialEnvironment(secretKey)}:${chargePayload.event}:${providerIdStr}:${chargePayload.data.status}`).digest("hex");

  // Paystack receives the locked merchant reference at initialization; the
  // attempt's public API reference is a different identity in real sessions.
  const attempt = await prisma.paymentAttempt.findUnique({
    where: { merchantReference: reference },
    include: { payment: true },
  });

  const now = new Date();

  // If attempt is completely unknown
  if (!attempt) {
    const upserted = await prisma.paymentWebhookEvent.upsert({
      where: { eventFingerprint },
      update: {
        processingStatus: "RECONCILIATION_REQUIRED",
        reconciliationReason: "PROVIDER_REFERENCE_CONFLICT",
      },
      create: {
        publicReference: event?.publicReference ?? eventReference(),
        provider: "PAYSTACK",
        environment: event?.environment ?? "SANDBOX",
        eventFingerprint,
        merchantReference: reference,
        providerPaymentId: providerIdStr,
        providerStatus: chargePayload.data.status,
        normalizedStatus: "UNKNOWN",
        processingStatus: "RECONCILIATION_REQUIRED",
        credentialVersion: event?.credentialVersion ?? "test-v1",
        sourceAddress: input.sourceAddress ?? "webhook",
        sourceAddressVerified: false,
        signatureVerified: true,
        merchantVerified: false,
        amountVerified: false,
        providerDataVerified: false,
        safePayloadSnapshot: projectPaystackWebhookSnapshot(payload) as unknown as Prisma.InputJsonValue,
        unknownFieldCount: 0,
        reconciliationReason: "PROVIDER_REFERENCE_CONFLICT",
      },
    });
    return Object.freeze({ outcome: "RECONCILIATION_REQUIRED", eventPublicReference: upserted.publicReference, ledgerJournalReference: null });
  }

  const payment = attempt.payment;

  // Secondary confirmation via Verify API
  const client = effectiveClientOverride ?? new PaystackClient({ secretKey });
  let verifiedTx: Awaited<ReturnType<typeof client.verifyTransaction>>;
  try {
    verifiedTx = await client.verifyTransaction(reference);
  } catch (error) {
    throw new PaymentError("PAYSTACK_VERIFICATION_FAILED", "Paystack transaction verification call failed.", true, { cause: error });
  }

  const rawVerifyObj = verifiedTx as unknown as Record<string, unknown>;
  const verifyData = (rawVerifyObj && typeof rawVerifyObj.data === "object" && rawVerifyObj.data !== null)
    ? (rawVerifyObj.data as Record<string, unknown>)
    : rawVerifyObj;
  const verifyStatus = typeof verifyData?.status === "string" ? verifyData.status : undefined;
  const verifyCurrency = typeof verifyData?.currency === "string" ? verifyData.currency : undefined;
  const verifyAmount = typeof verifyData?.amount === "number" ? verifyData.amount : undefined;

  const credentialEnvironment = paystackCredentialEnvironment(secretKey);
  const productionRuntime = classifyRuntimeEnvironment().runtime === "production";
  const hasMatchingEnvironment = (
    candidatePayment: { isQaAcceptance?: boolean; qaAcceptanceRunId?: string | null },
    candidateAttempt: { providerEnvironment?: PaymentProviderEnvironment | null },
  ) => isPaystackReceiptEnvironmentBound({
    attemptEnvironment: candidateAttempt.providerEnvironment,
    eventEnvironment: event?.environment,
    credentialEnvironment,
    verifiedDomain: verifyData?.domain,
    payloadDomain: chargePayload.data.domain,
    signatureVerified: event?.signatureVerified,
    isQaAcceptance: candidatePayment.isQaAcceptance,
    qaAcceptanceRunId: candidatePayment.qaAcceptanceRunId,
    productionRuntime,
  });

  if (!hasMatchingEnvironment(payment, attempt)) {
    // Keep foreign-environment evidence visible without changing the matched
    // commercial payment, reserving its funds, or blocking a valid live receipt.
    const quarantined = await prisma.paymentWebhookEvent.upsert({
      where: { eventFingerprint },
      update: {
        processingStatus: "RECONCILIATION_REQUIRED",
        reconciliationReason: "MERCHANT_MISMATCH",
        rejectionCode: "PAYSTACK_ENVIRONMENT_MISMATCH",
        merchantVerified: false,
        providerDataVerified: false,
        leaseToken: null,
        leaseExpiresAt: null,
      },
      create: {
        publicReference: event?.publicReference ?? eventReference(),
        provider: "PAYSTACK",
        environment: event?.environment ?? credentialEnvironment ?? "SANDBOX",
        eventFingerprint,
        merchantReference: reference,
        providerPaymentId: providerIdStr,
        providerStatus: chargePayload.data.status,
        normalizedStatus: "COMPLETE",
        processingStatus: "RECONCILIATION_REQUIRED",
        credentialVersion: event?.credentialVersion ?? attempt.providerCredentialVersion,
        sourceAddress: input.sourceAddress ?? "webhook",
        signatureVerified: event?.signatureVerified === true,
        merchantVerified: false,
        amountVerified: false,
        providerDataVerified: false,
        safePayloadSnapshot: projectPaystackWebhookSnapshot(payload) as unknown as Prisma.InputJsonValue,
        reconciliationReason: "MERCHANT_MISMATCH",
        rejectionCode: "PAYSTACK_ENVIRONMENT_MISMATCH",
      },
    });
    return Object.freeze({
      outcome: "RECONCILIATION_REQUIRED",
      eventPublicReference: quarantined.publicReference,
      ledgerJournalReference: null,
    });
  }

  const isVerifiedSuccess = verifyStatus === "success";
  const isMerchantMatching = verifyData?.reference === reference && String(verifyData?.id) === providerIdStr;
  const isCurrencyZar = verifyCurrency === "ZAR" && currency === "ZAR";
  const expectedCents = zarToSubunitCents(attempt.amount.toString());
  const actualVerifiedAmount = verifyAmount ?? -1;
  const isAmountMatching = actualVerifiedAmount === amountCents && actualVerifiedAmount === expectedCents;

  if (!isVerifiedSuccess || !isMerchantMatching || !isCurrencyZar || !isAmountMatching) {
    const reason: PaymentReconciliationReasonCode = !isMerchantMatching
      ? "PROVIDER_REFERENCE_CONFLICT"
      : !isCurrencyZar
      ? "AMOUNT_MISMATCH"
      : !isAmountMatching
        ? "AMOUNT_MISMATCH"
        : "CONFLICTING_PROVIDER_STATUS";

    return withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
      const upserted = await tx.paymentWebhookEvent.upsert({
        where: { eventFingerprint },
        update: {
          processingStatus: "RECONCILIATION_REQUIRED",
          reconciliationReason: reason,
          paymentId: payment.id,
          attemptId: attempt.id,
          merchantVerified: isMerchantMatching,
          amountVerified: isAmountMatching,
          providerDataVerified: isVerifiedSuccess && isMerchantMatching,
        },
        create: {
          publicReference: event?.publicReference ?? eventReference(),
          provider: "PAYSTACK",
          environment: event?.environment ?? "SANDBOX",
          eventFingerprint,
          merchantReference: reference,
          providerPaymentId: providerIdStr,
          providerStatus: chargePayload.data.status,
          // Signed charge.success is immutable intake evidence. A differing
          // Verify outcome belongs to reconciliation, not this receipt field.
          normalizedStatus: "COMPLETE",
          processingStatus: "RECONCILIATION_REQUIRED",
          paymentId: payment.id,
          attemptId: attempt.id,
          credentialVersion: attempt.providerCredentialVersion,
          sourceAddress: input.sourceAddress ?? "webhook",
          sourceAddressVerified: false,
          signatureVerified: true,
          merchantVerified: isMerchantMatching,
          amountVerified: isAmountMatching,
          providerDataVerified: isVerifiedSuccess && isMerchantMatching,
          safePayloadSnapshot: projectPaystackWebhookSnapshot(payload) as unknown as Prisma.InputJsonValue,
          unknownFieldCount: 0,
          reconciliationReason: reason,
        },
      });

      await openPaymentReconciliationCaseWithinTransaction(tx, {
        paymentId: payment.id,
        attemptId: attempt.id,
        webhookEventId: upserted.id,
        provider: "PAYSTACK",
        reason,
        safeEvidence: {
          eventReference: upserted.publicReference,
          expectedCents,
          receivedCents: actualVerifiedAmount,
          verifiedStatus: verifyStatus ?? "UNKNOWN",
        },
      });

      await tx.payment.update({ where: { id: payment.id }, data: { reconciliationStatus: "REQUIRED" } });
      return Object.freeze({ outcome: "RECONCILIATION_REQUIRED", eventPublicReference: upserted.publicReference, ledgerJournalReference: null });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  }

  // Handle late success for cancelled or expired attempts
  if (attempt.status === "CANCELLED" || attempt.status === "EXPIRED") {
    return prisma.$transaction(async (tx) => {
      const upserted = await tx.paymentWebhookEvent.upsert({
        where: { eventFingerprint },
        update: {
          processingStatus: "RECONCILIATION_REQUIRED",
          reconciliationReason: "OUT_OF_ORDER_EVENT",
          paymentId: payment.id,
          attemptId: attempt.id,
          merchantVerified: true,
          amountVerified: true,
          providerDataVerified: true,
          normalizedStatus: "COMPLETE",
          verifiedAt: now,
        },
        create: {
          publicReference: event?.publicReference ?? eventReference(),
          provider: "PAYSTACK",
          environment: event?.environment ?? "SANDBOX",
          eventFingerprint,
          merchantReference: reference,
          providerPaymentId: providerIdStr,
          providerStatus: chargePayload.data.status,
          normalizedStatus: "COMPLETE",
          processingStatus: "RECONCILIATION_REQUIRED",
          paymentId: payment.id,
          attemptId: attempt.id,
          credentialVersion: attempt.providerCredentialVersion,
          sourceAddress: input.sourceAddress ?? "webhook",
          sourceAddressVerified: false,
          signatureVerified: true,
          merchantVerified: true,
          amountVerified: true,
          providerDataVerified: true,
          safePayloadSnapshot: projectPaystackWebhookSnapshot(payload) as unknown as Prisma.InputJsonValue,
          unknownFieldCount: 0,
          reconciliationReason: "OUT_OF_ORDER_EVENT",
          verifiedAt: now,
        },
      });

      await openPaymentReconciliationCaseWithinTransaction(tx, {
        paymentId: payment.id,
        attemptId: attempt.id,
        webhookEventId: upserted.id,
        provider: "PAYSTACK",
        reason: "OUT_OF_ORDER_EVENT",
        safeEvidence: {
          eventReference: upserted.publicReference,
          message: `Late success received for ${attempt.status} attempt`,
          reference,
          providerPaymentId: providerIdStr,
        },
      });

      await tx.payment.update({ where: { id: payment.id }, data: { reconciliationStatus: "REQUIRED" } });
      return Object.freeze({ outcome: "RECONCILIATION_REQUIRED", eventPublicReference: upserted.publicReference, ledgerJournalReference: null });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  const resolvedEvent: PaymentWebhookEvent = (event?.id && event?.publicReference)
    ? (event as PaymentWebhookEvent)
    : await prisma.paymentWebhookEvent.upsert({
        where: { eventFingerprint },
        update: {},
        create: {
          publicReference: event?.publicReference ?? eventReference(),
          provider: "PAYSTACK",
          environment: event?.environment ?? "SANDBOX",
          eventFingerprint,
          merchantReference: reference,
          providerPaymentId: providerIdStr,
          providerStatus: chargePayload.data.status,
          normalizedStatus: "COMPLETE",
          processingStatus: "RECEIVED",
          credentialVersion: attempt.providerCredentialVersion,
          sourceAddress: input.sourceAddress ?? "webhook",
          sourceAddressVerified: false,
          signatureVerified: true,
          merchantVerified: true,
          amountVerified: true,
          providerDataVerified: true,
          safePayloadSnapshot: projectPaystackWebhookSnapshot(payload) as unknown as Prisma.InputJsonValue,
          unknownFieldCount: 0,
        },
      });

  // Check if already succeeded / duplicate (unless Verify API settled it first
  // without a signed webhook link yet, in which case attach signed provenance).
  const settledWithoutWebhook =
    attempt.status === "SUCCEEDED" &&
    payment.status === "SUCCEEDED" &&
    !payment.successWebhookEventId &&
    Boolean(
      payment.metadata &&
      typeof payment.metadata === "object" &&
      !Array.isArray(payment.metadata) &&
      (payment.metadata as Record<string, unknown>).verifiedVia === "PAYSTACK_VERIFY_API",
    );
  if (attempt.status === "SUCCEEDED" && payment.status === "SUCCEEDED" && !settledWithoutWebhook) {
    const existing = (resolvedEvent && (resolvedEvent.ledgerJournalId !== undefined || resolvedEvent.id))
      ? resolvedEvent
      : await prisma.paymentWebhookEvent.findUnique({ where: { eventFingerprint } });
    if (existing) {
      const journal = existing.ledgerJournalId
        ? await prisma.ledgerJournal.findUnique({ where: { id: existing.ledgerJournalId }, select: { reference: true } })
        : null;
      return Object.freeze({ outcome: "DUPLICATE", eventPublicReference: existing.publicReference, ledgerJournalReference: journal?.reference ?? null });
    }
  }

  // Atomically apply verified payment
  const applyResult = await withPaymentDatabaseRetry(async () => {
    return prisma.$transaction(async (tx) => {
      // Find or verify PaymentWebhookEvent status
      const freshEvent = await tx.paymentWebhookEvent.findUnique({ where: { id: resolvedEvent.id } });
      if (freshEvent && (freshEvent.processingStatus === "APPLIED" || freshEvent.processingStatus === "DUPLICATE")) {
        const journal = freshEvent.ledgerJournalId ? await tx.ledgerJournal.findUnique({ where: { id: freshEvent.ledgerJournalId }, select: { reference: true } }) : null;
        return Object.freeze({ outcome: "DUPLICATE" as const, eventPublicReference: freshEvent.publicReference, ledgerJournalReference: journal?.reference ?? null });
      }

      // Consistent lock order: Order -> Payment -> PaymentAttempt -> LedgerAccounts
      if (payment.orderId) {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${payment.orderId} FOR UPDATE`);
      }
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`);
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PaymentAttempt" WHERE "id" = ${attempt.id} FOR UPDATE`);

      const [freshPayment, freshAttempt] = await Promise.all([
        tx.payment.findUnique({ where: { id: payment.id } }),
        tx.paymentAttempt.findUnique({ where: { id: attempt.id } }),
      ]);

      if (!freshPayment || !freshAttempt) {
        throw new PaymentError("PAYSTACK_TRANSACTION_NOT_FOUND", "Payment or attempt could not be reloaded.");
      }

      if (!hasMatchingEnvironment(freshPayment, freshAttempt)) {
        throw new PaymentError("PAYSTACK_EVENT_CONFLICT", "Payment environment changed before receipt application.");
      }

      if (freshAttempt.status === "SUCCEEDED" && freshPayment.status === "SUCCEEDED") {
        const needsWebhookBackfill =
          !freshPayment.successWebhookEventId &&
          Boolean(
            freshPayment.metadata &&
            typeof freshPayment.metadata === "object" &&
            !Array.isArray(freshPayment.metadata) &&
            (freshPayment.metadata as Record<string, unknown>).verifiedVia === "PAYSTACK_VERIFY_API",
          );
        if (needsWebhookBackfill && freshPayment.successLedgerJournalId) {
          await tx.paymentWebhookEvent.update({
            where: { id: resolvedEvent.id },
            data: {
              processingStatus: "APPLIED",
              normalizedStatus: "COMPLETE",
              appliedAt: now,
              verifiedAt: now,
              leaseToken: null,
              leaseExpiresAt: null,
              paymentId: freshPayment.id,
              attemptId: freshAttempt.id,
              ledgerJournalId: freshPayment.successLedgerJournalId,
              signatureVerified: true,
              merchantVerified: true,
              amountVerified: true,
              providerDataVerified: true,
            },
          });
          await tx.payment.update({
            where: { id: freshPayment.id },
            data: {
              successWebhookEventId: resolvedEvent.id,
              version: { increment: 1 },
            },
          });
          await appendVerifiedPaymentEventWithinTransaction(tx, {
            payment: {
              id: freshPayment.id,
              publicReference: freshPayment.publicReference,
              subjectType: freshPayment.subjectType,
              orderId: freshPayment.orderId,
              marketplaceCheckoutId: freshPayment.marketplaceCheckoutId,
              subscriptionInvoiceId: freshPayment.subscriptionInvoiceId,
              managedMarketingRequestId: freshPayment.managedMarketingRequestId,
              userId: freshPayment.userId,
              amount: freshPayment.amount,
              currency: freshPayment.currency,
              successfulAttemptId: freshAttempt.id,
              successWebhookEventId: resolvedEvent.id,
            },
            attemptId: freshAttempt.id,
            webhookEventId: resolvedEvent.id,
            webhookEventReference: resolvedEvent.publicReference,
            verifiedAt: now,
            verifyRecoveryBackfill: true,
          });
          const journal = await tx.ledgerJournal.findUnique({
            where: { id: freshPayment.successLedgerJournalId },
            select: { reference: true },
          });
          return Object.freeze({
            outcome: "APPLIED" as const,
            eventPublicReference: resolvedEvent.publicReference,
            ledgerJournalReference: journal?.reference ?? null,
            postCommitAdminAlert: null,
          });
        }
        await tx.paymentWebhookEvent.update({ where: { id: resolvedEvent.id }, data: { processingStatus: "DUPLICATE", appliedAt: now } });
        return Object.freeze({ outcome: "DUPLICATE" as const, eventPublicReference: resolvedEvent.publicReference, ledgerJournalReference: null, postCommitAdminAlert: null });
      }

      // Ledger posting: PLATFORM-CASH-CLEARING-ZAR (Debit) and PLATFORM-CUSTOMER-FUNDS-HELD-ZAR (Credit)
      let cash: { id: string; code: string; purpose: string; category: string } | undefined;
      let held: { id: string; code: string; purpose: string; category: string } | undefined;
      if (freshPayment.isQaAcceptance) {
        const sandbox = await ensureQaPlatformSandboxAccountsInTx(tx);
        cash = sandbox.cashClearing;
        held = sandbox.fundsHeld;
      } else {
        const accounts = await tx.ledgerAccount.findMany({
          where: {
            wallet: { ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR", status: "ACTIVE" },
            code: { in: ["PLATFORM-CASH-CLEARING-ZAR", "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR"] },
            currency: "ZAR",
            status: "ACTIVE",
          },
          select: { id: true, code: true, purpose: true, category: true },
        });

        cash = accounts.find((a) => a.code === "PLATFORM-CASH-CLEARING-ZAR" && a.purpose === "CASH_CLEARING" && a.category === "ASSET");
        held = accounts.find((a) => a.code === "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR" && a.purpose === "HELD" && a.category === "LIABILITY");
      }

      if (!cash || !held) {
        throw new PaymentError("PAYMENT_PROVIDER_UNAVAILABLE", "Required payment receipt ledger accounts are unavailable.", true);
      }

      const journal = await postLedgerJournalWithinTransaction(tx, buildPaystackReceiptPosting({
        paymentPublicReference: freshPayment.publicReference,
        attemptPublicReference: freshAttempt.publicReference ?? `attempt-${freshAttempt.attemptNumber}`,
        eventPublicReference: resolvedEvent.publicReference,
        providerPaymentId: providerIdStr,
        amount: freshPayment.amount.toFixed(2),
        cashClearingAccountId: cash.id,
        customerFundsHeldAccountId: held.id,
      }));

      // Update attempt
      await tx.paymentAttempt.update({
        where: { id: freshAttempt.id },
        data: {
          // Initialization establishes the provider reference. The numeric
          // transaction ID is separate evidence retained on the webhook/journal.
          providerReference: freshAttempt.providerReference ?? providerIdStr,
          providerStatusCode: chargePayload.data.status,
          status: "SUCCEEDED",
          providerConfirmedAt: freshAttempt.providerConfirmedAt ?? now,
          completedAt: now,
          failureCategory: null,
          failureCode: null,
          failureMessage: null,
          version: { increment: 1 },
        },
      });

      // Update webhook event evidence and mark APPLIED inside the atomic
      // transaction so any downstream cancellation refund checks see coherent
      // verified-webhook evidence before committing or rolling back together.
      await tx.paymentWebhookEvent.update({
        where: { id: resolvedEvent.id },
        data: {
          processingStatus: "APPLIED",
          normalizedStatus: "COMPLETE",
          appliedAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          paymentId: freshPayment.id,
          attemptId: freshAttempt.id,
          ledgerJournalId: journal.id,
          sourceAddressVerified: true,
          signatureVerified: true,
          merchantVerified: true,
          amountVerified: true,
          providerDataVerified: true,
          verifiedAt: now,
        },
      });

      // Update payment
      await tx.payment.update({
        where: { id: freshPayment.id },
        data: {
          status: "SUCCEEDED",
          successfulAttemptId: freshAttempt.id,
          successWebhookEventId: resolvedEvent.id,
          successLedgerJournalId: journal.id,
          providerConfirmedAt: now,
          succeededAt: now,
          failedAt: null,
          cancelledAt: null,
          reconciliationStatus: "RESOLVED",
          version: { increment: 1 },
        },
      });

      // If this was a split wallet payment, consume the reserved wallet hold into platform held funds
      const splitMeta = freshPayment.metadata && typeof freshPayment.metadata === "object" && !Array.isArray(freshPayment.metadata)
        ? (freshPayment.metadata as Record<string, unknown>)
        : {};
      const splitWalletAmount = typeof splitMeta.walletAmount === "string" ? splitMeta.walletAmount : null;
      let walletReceipt: { amount: string; journalId: string } | null = null;
      if (splitWalletAmount && splitMeta.walletSplit) {
        const ownerType = (splitMeta.walletOwnerType as "CUSTOMER" | "STORE") || "CUSTOMER";
        const ownerId = (splitMeta.walletOwnerId as string) || (freshPayment.userId ?? "");
        walletReceipt = await consumeWalletSpendWithinTransaction(tx, {
          owner: { ownerType, ownerId },
          amount: splitWalletAmount,
          operationId: `paystack:wallet-consume:${freshPayment.publicReference}`,
          subject: {
            subjectType: freshPayment.subjectType as "COURIER_ORDER" | "MARKETPLACE_CHECKOUT",
            subjectId: freshPayment.orderId ?? freshPayment.marketplaceCheckoutId ?? freshPayment.id,
            subjectReference: freshPayment.publicReference,
          },
          fromReserved: true,
          actorUserId: freshPayment.userId ?? undefined,
        });
      }

      // Record status history
      await tx.paymentStatusHistory.create({
        data: {
          paymentId: freshPayment.id,
          attemptId: freshAttempt.id,
          fromStatus: freshPayment.status,
          toStatus: "SUCCEEDED",
          reasonCode: "PAYSTACK_VERIFIED_COMPLETE",
          actorType: "PROVIDER",
          metadata: {
            webhookEventReference: resolvedEvent.publicReference,
            providerPaymentId: providerIdStr,
            ledgerJournalReference: journal.reference,
          },
        },
      });

      const lateOrderState = freshPayment.orderId
        ? await tx.order.findUnique({
            where: { id: freshPayment.orderId },
            select: {
              id: true,
              orderNumber: true,
              status: true,
              storeId: true,
              customerId: true,
              parcelCancellationResolution: true,
            },
          })
        : null;

      const hasPendingOrCompletedCancel = Boolean(
        lateOrderState &&
          (lateOrderState.status === "CANCELLED" ||
            lateOrderState.parcelCancellationResolution?.status ===
              "PENDING_PAYMENT_RESOLUTION" ||
            lateOrderState.parcelCancellationResolution?.status?.startsWith(
              "COMPLETED",
            )),
      );

      if (hasPendingOrCompletedCancel && lateOrderState) {
        const cancelReason =
          lateOrderState.parcelCancellationResolution?.reason ??
          "Late payment settled after order cancellation request";

        await revokePendingDispatchOffersInTx(tx, {
          orderId: lateOrderState.id,
          actorSystemIdentity: "SYSTEM:PAYSTACK_LATE_WEBHOOK_CANCELLATION",
          actorRole: "SYSTEM",
          note: cancelReason,
        });

        await cancelUncollectedCodObligationInTx(tx, {
          orderId: lateOrderState.id,
          actorUserId:
            lateOrderState.parcelCancellationResolution?.requestedByUserId ??
            freshPayment.userId ??
            null,
          reason: cancelReason,
        });

        if (
          lateOrderState.status !== "CANCELLED" &&
          !isTerminalOrderStatus(lateOrderState.status)
        ) {
          await transitionOrderStatusInTx(tx, {
            orderId: lateOrderState.id,
            fromStatus: lateOrderState.status,
            toStatus: "CANCELLED",
            actorRole: "SYSTEM",
            reason: cancelReason,
            note: "Order cancelled automatically after late payment confirmation",
            source: "late_webhook_cancellation_resolution",
          });
        }

        const settlement = await settlePaidOrderCancellationInTx(tx, {
          orderId: lateOrderState.id,
          orderNumber: lateOrderState.orderNumber,
          storeId: lateOrderState.storeId,
          customerId: lateOrderState.customerId,
          payment: {
            id: freshPayment.id,
            publicReference: freshPayment.publicReference,
            userId: freshPayment.userId,
            provider: freshPayment.provider,
            status: "SUCCEEDED",
            amount: freshPayment.amount,
            totalRefundedAmount: freshPayment.totalRefundedAmount,
            totalRefundReservedAmount: freshPayment.totalRefundReservedAmount,
            version: freshPayment.version + 1,
            metadata: freshPayment.metadata,
            attempts: [],
          },
          reason: cancelReason,
          preferredActorUserId:
            lateOrderState.parcelCancellationResolution?.requestedByUserId ??
            freshPayment.userId,
          cancellationActorType: "SYSTEM",
          operationKeyPrefix: "late-webhook-cancel",
        });

        await upsertParcelCancellationResolutionInTx(tx, {
          orderId: lateOrderState.id,
          paymentId: freshPayment.id,
          status: "COMPLETED_LATE_PAYMENT_REFUND_INITIATED",
          operationId:
            lateOrderState.parcelCancellationResolution?.operationId ??
            `late-cancel:${lateOrderState.id}:${freshPayment.id}`,
          requestHash:
            lateOrderState.parcelCancellationResolution?.requestHash ??
            cancellationRequestHash({
              orderId: lateOrderState.id,
              requestedByUserId:
                lateOrderState.parcelCancellationResolution?.requestedByUserId ??
                freshPayment.userId ??
                "SYSTEM",
              actorRole: "SYSTEM",
              reason: cancelReason,
            }),
          requestedByUserId:
            lateOrderState.parcelCancellationResolution?.requestedByUserId ??
            freshPayment.userId ??
            lateOrderState.customerId ??
            "SYSTEM",
          actorRole:
            lateOrderState.parcelCancellationResolution?.actorRole ?? "SYSTEM",
          reason: cancelReason,
          walletOwnerType: settlement.walletOwnerType,
          walletOwnerId: settlement.walletOwnerId,
          walletRefundJournalId: settlement.walletRefundJournalId,
          paymentRefundId: settlement.paymentRefundId,
          decisionEvidence: {
            latePaymentSettled: true,
            webhookEventReference: resolvedEvent.publicReference,
            paymentRefundId: settlement.paymentRefundId,
            walletRefundJournalId: settlement.walletRefundJournalId,
          },
          resolved: true,
        });

        await openPaymentReconciliationCaseWithinTransaction(tx, {
          paymentId: freshPayment.id,
          attemptId: freshAttempt.id,
          webhookEventId: resolvedEvent.id,
          reason: "OUT_OF_ORDER_EVENT",
          provider: "PAYSTACK",
          safeEvidence: {
            latePaymentAfterCancelRequest: true,
            orderId: lateOrderState.id,
            paymentRefundId: settlement.paymentRefundId,
            walletRefundJournalId: settlement.walletRefundJournalId,
          },
        });
      } else {
        // Activate cash-on-delivery deposit if applicable
        await activateDepositCashOnDeliveryWithinTransaction(tx, {
          paymentId: freshPayment.id,
          orderId: freshPayment.orderId,
          amount: freshPayment.amount,
          verifiedEventReference: resolvedEvent.publicReference,
          walletReceipt: walletReceipt ?? undefined,
        });
        await confirmVerifiedCourierOrderWithinTransaction(tx, {
          subjectType: freshPayment.subjectType,
          orderId: freshPayment.orderId,
          publicReference: freshPayment.publicReference,
        });

        // Resolve open reconciliation cases if any
        await resolvePaymentReconciliationCasesWithinTransaction(tx, freshPayment.id, freshAttempt.id, "VERIFIED_COMPLETE");
      }

      // Update webhook event
      await tx.paymentWebhookEvent.update({
        where: { id: resolvedEvent.id },
        data: {
          processingStatus: "APPLIED",
          ledgerJournalId: journal.id,
          paymentId: freshPayment.id,
          attemptId: freshAttempt.id,
          merchantVerified: true,
          amountVerified: true,
          providerDataVerified: true,
          normalizedStatus: "COMPLETE",
          appliedAt: now,
          verifiedAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });

      // Append verified payment event intent
      await appendVerifiedPaymentEventWithinTransaction(tx, {
        payment: {
          id: freshPayment.id,
          publicReference: freshPayment.publicReference,
          subjectType: freshPayment.subjectType,
          orderId: freshPayment.orderId,
          marketplaceCheckoutId: freshPayment.marketplaceCheckoutId,
          subscriptionInvoiceId: freshPayment.subscriptionInvoiceId,
          managedMarketingRequestId: freshPayment.managedMarketingRequestId,
          userId: freshPayment.userId,
          amount: freshPayment.amount,
          currency: freshPayment.currency,
          successfulAttemptId: freshAttempt.id,
          successWebhookEventId: resolvedEvent.id,
        },
        attemptId: freshAttempt.id,
        webhookEventId: resolvedEvent.id,
        webhookEventReference: resolvedEvent.publicReference,
        verifiedAt: now,
      });

      let postCommitAdminAlert: AdminAlertEventInput | null = null;
      if (
        !hasPendingOrCompletedCancel &&
        (freshPayment.subjectType === "COURIER_ORDER" ||
          freshPayment.subjectType === "MARKETPLACE_CHECKOUT")
      ) {
        const isCourier = freshPayment.subjectType === "COURIER_ORDER";
        const split =
          isCourier && freshPayment.orderId
            ? await describeCourierOrderPaymentSplitFromDb(
                tx,
                freshPayment.orderId,
                freshPayment.publicReference,
              ).catch(() => null)
            : null;
        const refId = isCourier
          ? (freshPayment.orderId ?? freshPayment.publicReference)
          : (freshPayment.marketplaceCheckoutId ?? freshPayment.publicReference);
        postCommitAdminAlert = {
          eventType: isCourier ? "PARCEL_ORDER_PAID" : "MARKETPLACE_ORDER_PAID",
          aggregateReference: `${isCourier ? "parcel" : "marketplace"}:${refId}`,
          title: isCourier
            ? (split?.adminPaidTitle ?? `Parcel provider payment verified (${freshPayment.publicReference})`)
            : `Store marketplace order paid (${freshPayment.publicReference})`,
          summary: isCourier
            ? (split?.adminPaidSummary ?? `Paystack verified payment of R${freshPayment.amount.toFixed(2)}.`)
            : `Paystack verified payment of R${freshPayment.amount.toFixed(2)}.`,
          adminPath: isCourier && freshPayment.orderId
            ? `/admin/orders/${freshPayment.orderId}`
            : isCourier ? "/admin/orders" : "/admin/marketplace-checkout",
          relatedOrderId: freshPayment.orderId ?? undefined,
          metadata: {
            paymentReference: freshPayment.publicReference,
            subjectType: freshPayment.subjectType,
            amountZar: freshPayment.amount.toFixed(2),
            ...(split
              ? {
                  paymentMode: split.mode,
                  depositPaidZar: split.depositPaidZar,
                  cashDueZar: split.cashDueZar,
                }
              : {}),
          },
        };
        await recordAdminAlertIntentInTx(tx, postCommitAdminAlert);
      }

      return Object.freeze({
        outcome: "APPLIED" as const,
        eventPublicReference: resolvedEvent.publicReference,
        ledgerJournalReference: journal.reference,
        postCommitAdminAlert,
      });
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      // Late settlement also posts the wallet refund, reconciliation and
      // notification intents atomically. Allow the same budget as the
      // notification publisher. Provider verification stays outside the lock.
      timeout: 15_000,
    });
  });

  // Drain outbox asynchronously for immediate downstream effects
  consumeVerifiedPaymentEvents({ limit: 10 }).catch(reportVerifiedPaymentDispatchFailure);
  if (applyResult.outcome === "APPLIED" && applyResult.postCommitAdminAlert) {
    void emitAdminAlertNonBlocking(applyResult.postCommitAdminAlert);
  }

  return Object.freeze({
    outcome: applyResult.outcome,
    eventPublicReference: applyResult.eventPublicReference,
    ledgerJournalReference: applyResult.ledgerJournalReference,
  });
}

export async function processPaystackWebhook(
  input: Readonly<{
    rawBody: Buffer | string;
    signature: string | null;
    modernSignature?: string | null;
    modernWebhookSecrets?: readonly string[];
    sourceAddress?: string;
    secretKey?: string;
    environment?: PaymentProviderEnvironment;
    clientOverride?: PaystackClient;
  }>,
): Promise<PaystackWebhookApplicationResult> {
  const ingest = await ingestPaystackWebhook(input);
  if (ingest.event !== "charge.success") {
    return Object.freeze({
      outcome: "IGNORED_NON_CHARGE",
      eventPublicReference: ingest.eventPublicReference,
      ledgerJournalReference: null,
    });
  }
  return applyPaystackWebhookEvent({
    webhookEventId: ingest.webhookEventId,
    eventRecord: ingest.rawRecord,
    rawPayload: ingest.rawPayload,
    clientOverride: input.clientOverride,
    sourceAddress: input.sourceAddress,
    secretKey: input.secretKey,
  });
}

export interface ClaimedWebhookEvent {
  id: string;
  publicReference: string;
  provider: string;
  environment?: string;
  signatureVerified?: boolean;
  processingStatus: string;
  eventFingerprint: string;
  safePayloadSnapshot: Prisma.JsonValue;
  attemptCount: number;
  leaseToken: string;
}

export async function claimPaystackWebhookEventsBatch(options?: {
  batchSize?: number;
  leaseDurationMs?: number;
  merchantReferences?: readonly string[];
  clientOverride?: PaystackClient;
  secretKey?: string;
  excludeUnconfiguredSandbox?: boolean;
}): Promise<ClaimedWebhookEvent[]> {
  if (options?.merchantReferences?.length === 0) return [];
  if ((options?.merchantReferences?.length ?? 0) > 100) throw new Error("Webhook claim scope exceeds bounded batch size.");
  const batchSize = Math.max(1, Math.min(options?.batchSize ?? 50, 100));
  const leaseDurationMs = options?.leaseDurationMs ?? 60_000;
  const leaseToken = randomUUID();
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
  const sandboxAvailableInWorker = Boolean(
    options?.clientOverride ||
      options?.secretKey ||
      resolvePaystackStoredEventSecretKey("SANDBOX", true) ||
      resolveQaAcceptanceLaneConfig().eligible,
  );
  const skipUnconfiguredSandbox =
    options?.excludeUnconfiguredSandbox === true && !sandboxAvailableInWorker;

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "PaymentWebhookEvent"
      WHERE "provider" = 'PAYSTACK'
        ${skipUnconfiguredSandbox ? Prisma.sql`AND "environment" <> 'SANDBOX'` : Prisma.empty}
        ${options?.merchantReferences ? Prisma.sql`AND "merchantReference" IN (${Prisma.join([...options.merchantReferences])})` : Prisma.empty}
        AND (
          "itnProcessingStatus" = 'RECEIVED'
          OR ("itnProcessingStatus" = 'PROCESSING' AND "leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" < ${now})
        )
        AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
      ORDER BY "receivedAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);

    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.id);
    await tx.paymentWebhookEvent.updateMany({
      where: { id: { in: ids } },
      data: {
        processingStatus: "PROCESSING",
        leaseToken,
        leaseExpiresAt,
        lastAttemptAt: now,
        attemptCount: { increment: 1 },
      },
    });

    const claimed = await tx.paymentWebhookEvent.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        publicReference: true,
        provider: true,
        environment: true,
        signatureVerified: true,
        processingStatus: true,
        eventFingerprint: true,
        safePayloadSnapshot: true,
        attemptCount: true,
      },
    });

    return claimed.map((c) => ({ ...c, leaseToken }));
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function processClaimedPaystackWebhookEvent(
  event: ClaimedWebhookEvent,
  options?: { clientOverride?: PaystackClient; secretKey?: string },
): Promise<{ outcome: string; eventPublicReference: string }> {
  const payload = event.safePayloadSnapshot as Record<string, unknown> | null;
  const eventName = (payload && typeof payload.event === "string") ? payload.event : "unknown";
  const data = (payload && typeof payload.data === "object" && payload.data !== null)
    ? (payload.data as Record<string, unknown>)
    : {};

  if (eventName !== "charge.success" && classifyRuntimeEnvironment().runtime === "production" &&
      (event.environment !== "PRODUCTION" || event.signatureVerified !== true ||
        (data.domain !== undefined && data.domain !== "live"))) {
    // QA signatures never authorize a real payout, refund, or dispute mutation.
    // Keep the inbox record for independent review instead of routing it into
    // commercial financial handlers.
    await prisma.paymentWebhookEvent.updateMany({
      where: { id: event.id, leaseToken: event.leaseToken },
      data: {
        processingStatus: "RECONCILIATION_REQUIRED",
        reconciliationReason: "MERCHANT_MISMATCH",
        rejectionCode: "PAYSTACK_ENVIRONMENT_MISMATCH",
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    return { outcome: "RECONCILIATION_REQUIRED", eventPublicReference: event.publicReference };
  }

  const now = new Date();
  let finalStatus: "APPLIED" | "IGNORED_UNSUPPORTED" | "RECONCILIATION_REQUIRED" = "APPLIED";
  let outcome = "APPLIED";

  try {
    if (eventName === "charge.success") {
      const chargeResult = await applyPaystackWebhookEvent({
        webhookEventId: event.id,
        webhookEventReference: event.publicReference,
        eventRecord: event as unknown as Partial<PaymentWebhookEvent>,
        rawPayload: payload as unknown as PaystackWebhookPayload,
        clientOverride: options?.clientOverride,
        secretKey: options?.secretKey,
      });
      if (chargeResult.outcome === "RECONCILIATION_REQUIRED") {
        finalStatus = "RECONCILIATION_REQUIRED";
      }
      outcome = chargeResult.outcome;
    } else if (eventName.startsWith("transfer.")) {
      const merchantReference = typeof data.reference === "string" ? data.reference : "";
      const transferCode = typeof data.transfer_code === "string" ? data.transfer_code : undefined;

      if (eventName === "transfer.success") {
        const amountCents = typeof data.amount === "number" ? data.amount : 0;
        const currency = typeof data.currency === "string" ? data.currency : "UNKNOWN";
        const recipientCode = typeof data.recipient === "object" && data.recipient !== null
          ? (data.recipient as { recipient_code?: string }).recipient_code
          : undefined;

        const res = await handlePaystackTransferSuccess({
          merchantReference,
          transferCode,
          amountCents,
          currency,
          recipientCode,
        });
        outcome = res.outcome;
        if (res.outcome === "RECONCILIATION_REQUIRED") {
          finalStatus = "RECONCILIATION_REQUIRED";
        }
      } else if (eventName === "transfer.failed") {
        const failureMessage = typeof data.reason === "string" ? data.reason : (typeof data.gateway_response === "string" ? data.gateway_response : undefined);
        const res = await handlePaystackTransferFailed({
          merchantReference,
          transferCode,
          failureMessage,
        });
        outcome = res.outcome;
        if (res.outcome === "RECONCILIATION_REQUIRED") {
          finalStatus = "RECONCILIATION_REQUIRED";
        }
      } else if (eventName === "transfer.reversed") {
        const reason = typeof data.reason === "string" ? data.reason : undefined;
        const res = await handlePaystackTransferReversed({
          merchantReference,
          transferCode,
          reason,
        });
        outcome = res.outcome;
      } else {
        outcome = "IGNORED_TRANSFER_EVENT";
      }
    } else if (eventName.startsWith("refund.")) {
      const providerRefundId = data.id !== undefined && data.id !== null ? String(data.id) : undefined;
      const ref = typeof data.reference === "string" ? data.reference : (typeof data.transaction_reference === "string" ? data.transaction_reference : undefined);

      const attempt = await prisma.refundExecutionAttempt.findFirst({
        where: {
          OR: [
            ...(providerRefundId ? [{ providerRefundId }] : []),
            ...(ref ? [{ requestHash: { contains: ref } }] : []),
            ...(providerRefundId ? [{ safeResultSnapshot: { path: ["providerRefundId"], equals: providerRefundId } }] : []),
          ],
        },
        include: { refund: true },
      });

      if (attempt) {
        const status = typeof data.status === "string" ? data.status.toLowerCase() : "";
        let providerStatusResult: "SUCCEEDED" | "FAILED" | "UNKNOWN" | "NEEDS_ATTENTION" | "PROCESSING" = "UNKNOWN";
        if (status === "processed") providerStatusResult = "SUCCEEDED";
        else if (status === "failed") providerStatusResult = "FAILED";
        else if (status === "needs-attention" || status === "needs_attention") providerStatusResult = "NEEDS_ATTENTION";
        else if (status === "pending" || status === "processing") providerStatusResult = "PROCESSING";

        await finalizeProviderRefundAttempt({
          actorUserId: attempt.initiatedByUserId,
          refundPublicReference: attempt.refund.publicReference,
          attemptPublicReference: attempt.publicReference,
          result: {
            status: providerStatusResult,
            providerRefundId,
            providerStatusCode: typeof data.status === "string" ? data.status : undefined,
            definitive: providerStatusResult === "SUCCEEDED" || providerStatusResult === "FAILED",
          },
        });
        outcome = "REFUND_FINALIZED";
      } else {
        outcome = "REFUND_ATTEMPT_NOT_FOUND";
      }
    } else if (eventName.startsWith("charge.dispute.")) {
      const disputeId = data.id !== undefined && data.id !== null ? String(data.id) : undefined;
      const paymentRef = typeof data.reference === "string" ? data.reference : undefined;
      const amount = typeof data.amount === "number" ? (data.amount / 100).toFixed(2) : "0.00";

      if (eventName === "charge.dispute.create") {
        await openPaymentDispute({
          paymentPublicReference: paymentRef,
          providerDisputeId: disputeId,
          amount,
          currency: "ZAR",
          providerStatus: typeof data.status === "string" ? data.status : "open",
          safeEvidence: sanitizeEvidenceSnapshot(data),
          actorType: "PROVIDER",
        });
        outcome = "DISPUTE_OPENED";
      } else if (eventName === "charge.dispute.remind") {
        await updatePaymentDisputeEvidence({
          providerDisputeId: disputeId,
          providerStatus: typeof data.status === "string" ? data.status : "remind",
          safeEvidence: sanitizeEvidenceSnapshot(data),
          actorType: "PROVIDER",
        });
        outcome = "DISPUTE_REMIND_RECORDED";
      } else if (eventName === "charge.dispute.resolve") {
        const resolution = typeof data.resolution === "string" && data.resolution.toLowerCase().includes("merchant") ? "WON" : "LOST";
        await resolvePaymentDispute({
          providerDisputeId: disputeId,
          resolution,
          providerStatus: typeof data.status === "string" ? data.status : resolution.toLowerCase(),
          actorType: "PROVIDER",
        });
        outcome = "DISPUTE_RESOLVED";
      }
    } else {
      // Unsupported signed event (e.g. customeridentification, etc.)
      finalStatus = "IGNORED_UNSUPPORTED";
      outcome = "IGNORED_UNSUPPORTED";
    }

    // Finalize lease atomically with matching leaseToken (for events whose lease wasn't already cleared in-transaction)
    if (eventName !== "charge.success" || outcome !== "APPLIED") {
      await prisma.paymentWebhookEvent.updateMany({
        where: { id: event.id, leaseToken: event.leaseToken },
        data: {
          processingStatus: finalStatus,
          appliedAt: finalStatus === "APPLIED" ? now : undefined,
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
    }

    return { outcome, eventPublicReference: event.publicReference };
  } catch (error) {
    if (
      error instanceof PaymentError &&
      error.code === "PAYSTACK_NOT_CONFIGURED" &&
      event.environment === "SANDBOX"
    ) {
      await prisma.paymentWebhookEvent.updateMany({
        where: { id: event.id, leaseToken: event.leaseToken },
        data: {
          processingStatus: "RECEIVED",
          attemptCount: Math.max(0, event.attemptCount - 1),
          nextAttemptAt: new Date(Date.now() + 60_000),
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
      return {
        outcome: "DEFERRED_MISSING_SANDBOX_CREDENTIALS",
        eventPublicReference: event.publicReference,
      };
    }

    const delayMs = Math.min(1000 * Math.pow(2, event.attemptCount), 3600 * 1000);
    const nextAttemptAt = new Date(Date.now() + delayMs);
    const newStatus = event.attemptCount >= 10 ? "RECONCILIATION_REQUIRED" : "RECEIVED";

    await prisma.paymentWebhookEvent.updateMany({
      where: { id: event.id, leaseToken: event.leaseToken },
      data: {
        processingStatus: newStatus,
        nextAttemptAt,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });

    throw error;
  }
}

export async function applyPaystackWebhookEventsBatch(options?: {
  batchSize?: number;
  leaseDurationMs?: number;
  clientOverride?: PaystackClient;
  secretKey?: string;
  excludeUnconfiguredSandbox?: boolean;
}) {
  const claimed = await claimPaystackWebhookEventsBatch({
    ...options,
    excludeUnconfiguredSandbox: options?.excludeUnconfiguredSandbox ?? true,
  });
  if (claimed.length === 0) {
    return {
      itemsExamined: 0,
      itemsClaimed: 0,
      itemsCompleted: 0,
      itemsSkipped: 0,
      itemsRetried: 0,
      itemsReconciled: 0,
      safeSummary: "No pending Paystack webhook events in inbox.",
    };
  }

  let itemsCompleted = 0;
  let itemsSkipped = 0;
  let itemsRetried = 0;
  let itemsReconciled = 0;

  for (const event of claimed) {
    try {
      const result = await processClaimedPaystackWebhookEvent(event, {
        clientOverride: options?.clientOverride,
        secretKey: options?.secretKey,
      });
      if (result.outcome === "RECONCILIATION_REQUIRED") {
        itemsReconciled += 1;
      } else if (
        result.outcome === "IGNORED_UNSUPPORTED" ||
        result.outcome === "DEFERRED_MISSING_SANDBOX_CREDENTIALS"
      ) {
        itemsSkipped += 1;
      } else {
        itemsCompleted += 1;
      }
    } catch (err) {
      console.error("applyPaystackWebhookEventsBatch error processing event:", err);
      itemsRetried += 1;
    }
  }

  return {
    itemsExamined: claimed.length,
    itemsClaimed: claimed.length,
    itemsCompleted,
    itemsSkipped,
    itemsRetried,
    itemsReconciled,
    safeSummary: `Processed ${claimed.length} claimed webhook events: ${itemsCompleted} completed, ${itemsReconciled} reconciliation needed, ${itemsSkipped} unsupported skipped, ${itemsRetried} retrying.`,
  };
}
