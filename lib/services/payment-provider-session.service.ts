/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 20 delegates remain dynamic until Prisma generation is permitted. */
import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { assertPaystackCheckout } from "@/lib/payments/checkout-provider-policy";
import { currentPaymentReservationQuery, hasCurrentPaymentReservation } from "@/lib/marketplace-checkout/payment-reservation";
import { prisma } from "@/lib/db/prisma";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import { newCommerceAdmissionBlockReason } from "@/lib/runtime/new-commerce-admission.server";
import type { ProviderSessionDto } from "@/lib/dto/payment.dto";
import { assertParcelPaymentDeadlineOpen } from "@/lib/payments/parcel-payment-deadline";
import { PaymentError } from "@/lib/payments/errors";
import { canonicalPaymentHash } from "@/lib/payments/hash";
import { createMerchantReference } from "@/lib/payments/merchant-reference";
import { toPaymentAttemptDto } from "@/lib/payments/payment-dto-mappers";
import { assertPaymentAttemptTransition } from "@/lib/payments/payment-attempt-state-machine";
import { assertPaymentTransition } from "@/lib/payments/payment-state-machine";
import { sanitizeProviderSnapshot } from "@/lib/payments/provider-snapshot-policy";
import {
  PaymentProviderRegistry,
  createAuthorizedProductionPaymentProviderRegistry,
} from "@/lib/payments/providers/payment-provider-registry";
import { isControlledAcceptancePaymentAuthorized, toControlledAcceptanceCents } from "@/lib/payments/controlled-acceptance.service";
import { isPaystackEftChannelApproved } from "@/lib/payments/providers/paystack/paystack-config";
import type {
  PaymentChannel,
  PaymentProviderAdapter,
  ProviderCheckoutSessionInput,
  ProviderCheckoutSessionResult,
} from "@/lib/payments/providers/payment-provider-adapter";
import {
  definitiveProviderError,
  normalizeCheckoutInitiationError,
  type NormalizedProviderError,
} from "@/lib/payments/providers/provider-errors";
import { validateProviderResult, type ValidatedProviderResult } from "@/lib/payments/providers/provider-result-validation";
import { buildServerMarketplacePaymentCallbackUrls, buildServerPaymentCallbackUrls, type PaymentCallbackUrls } from "@/lib/payments/return-url-policy";
import { withPaymentDatabaseRetry } from "@/lib/payments/retry";
import { PAYMENT_SESSION_POLICY_VERSION, type PaymentAttemptState, type PaymentProviderCode, type PaymentState } from "@/lib/payments/types";
import { CreateProviderSessionSchema, type CreateProviderSessionInput } from "@/lib/validation/payments";
import { membershipAllows } from "@/lib/client-platform/store-permissions";
import { assertPaymentSubjectIntegrity } from "@/lib/payments/payment-subject-policy";
import { openPaymentReconciliationCaseWithinTransaction } from "@/lib/services/payment-reconciliation.service";
import { resolveParcelWalletFundingAuthorityInTx } from "@/lib/services/wallet-spending.service";

const DEFAULT_TIMEOUT_MS = 10_000;
const UNRESOLVED_ATTEMPTS = ["RESERVED", "REQUESTING", "REQUIRES_ACTION", "PROCESSING", "UNKNOWN"] as const;

type SessionDependencies = Readonly<{
  registry?: PaymentProviderRegistry;
  callbackUrls?: (publicReference: string) => PaymentCallbackUrls;
  timeoutMs?: number;
}>;

async function resolveRegistryForPayment(
  paymentId: string,
  expectedPayerUserId?: string,
): Promise<PaymentProviderRegistry> {
  if (typeof (prisma as { payment?: { findUnique?: unknown } })?.payment?.findUnique === "function") {
    const paymentMeta = await prisma.payment.findUnique({
      where: { id: paymentId },
      select: { isQaAcceptance: true, userId: true },
    });
    if (paymentMeta?.isQaAcceptance) {
      const qaUserId = expectedPayerUserId ?? paymentMeta.userId;
      if (!qaUserId) {
        throw new PaymentError(
          "PAYMENT_PAYER_NOT_AUTHORIZED",
          "QA sandbox checkout requires an enrolled QA acceptance account.",
        );
      }
      const { resolveQaAcceptanceSessionContext } = await import("@/lib/qa-acceptance/access");
      const qaCtx = await resolveQaAcceptanceSessionContext(qaUserId);
      if (!qaCtx) {
        throw new PaymentError(
          "PAYMENT_PAYER_NOT_AUTHORIZED",
          "QA sandbox checkout is restricted to enrolled QA acceptance accounts.",
        );
      }
      const { buildQaSandboxProviderReadiness, createQaPaystackAdapter } = await import("@/lib/qa-acceptance/config");
      const configuration = buildQaSandboxProviderReadiness();
      const paystackReady = configuration[0]?.checkoutReadiness.ready;
      return new PaymentProviderRegistry({
        adapters: paystackReady ? [createQaPaystackAdapter()] : [],
        configuration: [...configuration],
      });
    }
  }
  const payerId = expectedPayerUserId ?? paymentId;
  const controlledAcceptanceApproved = paymentId
    ? await isControlledAcceptancePaymentAuthorized(paymentId, payerId).catch(() => false)
    : false;
  return createAuthorizedProductionPaymentProviderRegistry(
    controlledAcceptanceApproved ? { controlledAcceptanceApproved: true } : undefined,
  );
}

type ReservedAttemptRecord = Parameters<typeof toPaymentAttemptDto>[0] & Readonly<{
  paymentId: string;
  idempotencyKey: string;
  requestHash: string;
  version: number;
}>;

type ReservedSession = Readonly<{
  paymentId: string;
  paymentStatus: PaymentState;
  paymentPublicReference: string;
  payerUserId: string;
  payerEmail: string;
  payerName: string | null;
  orderReference: string;
  amount: string;
  currency: "ZAR";
  description: string;
  attempt: ReservedAttemptRecord;
  requestHash: string;
  callbackUrls: PaymentCallbackUrls;
  paymentChannel: PaymentChannel;
  replayed: boolean;
}>;

function safeCustomerReference(userId: string): string {
  return `payer_${createHash("sha256").update(userId).digest("hex").slice(0, 20)}`;
}

function newPublicAttemptReference(): string {
  return `pat_${randomBytes(18).toString("base64url")}`;
}

function validPayerEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function providerRequestInput(reservation: ReservedSession): ProviderCheckoutSessionInput {
  return Object.freeze({
    merchantReference: reservation.attempt.merchantReference,
    paymentPublicReference: reservation.paymentPublicReference,
    amount: reservation.amount,
    currency: "ZAR",
    customerReference: safeCustomerReference(reservation.payerUserId),
    customerEmail: reservation.payerEmail,
    ...(reservation.payerName ? { customerName: reservation.payerName } : {}),
    orderReference: reservation.orderReference,
    returnUrl: reservation.callbackUrls.returnUrl,
    cancelUrl: reservation.callbackUrls.cancelUrl,
    notificationUrl: reservation.callbackUrls.notificationUrl,
    description: reservation.description,
    providerOperationKey: reservation.attempt.merchantReference,
    paymentChannel: reservation.paymentChannel,
  });
}

function attemptHash(args: {
  paymentId: string;
  provider: PaymentProviderCode;
  amount: string;
  currency: "ZAR";
  callbackUrls: PaymentCallbackUrls;
  description: string;
  configurationFingerprint: string;
  paymentChannel?: PaymentChannel;
}): string {
  return canonicalPaymentHash({
    paymentId: args.paymentId,
    provider: args.provider,
    ...(args.paymentChannel && args.paymentChannel !== "CARD" ? { paymentChannel: args.paymentChannel } : {}),
    amount: args.amount,
    currency: args.currency,
    merchantReferenceSemantics: "kt:payment:<public-reference>:attempt:<locked-counter>",
    returnRouteId: args.callbackUrls.returnRouteId,
    cancelRouteId: args.callbackUrls.cancelRouteId,
    notificationRouteId: args.callbackUrls.notificationRouteId,
    description: args.description,
    configurationFingerprint: args.configurationFingerprint,
    policyVersion: PAYMENT_SESSION_POLICY_VERSION,
  });
}

function sessionDto(args: {
  paymentId: string;
  paymentStatus: string;
  attempt: Parameters<typeof toPaymentAttemptDto>[0];
  replayed: boolean;
}): ProviderSessionDto {
  return Object.freeze({
    paymentId: args.paymentId,
    paymentStatus: args.paymentStatus as PaymentState,
    attempt: toPaymentAttemptDto(args.attempt),
    replayed: args.replayed,
  });
}

async function assertManagedMarketingPaymentPayable(tx: Prisma.TransactionClient, payment: {
  subjectType: string; userId: string | null; orderId: string | null; marketplaceCheckoutId: string | null; marketplaceOrderId: string | null; purpose: string;
  subscriptionInvoiceId: string | null; managedMarketingRequestId: string | null; amount: Prisma.Decimal; currency: string;
}, payerId: string, explicitStoreId?: string | null) {
  if (payment.subjectType !== "MANAGED_MARKETING_REQUEST") return null;
  if (!payment.managedMarketingRequestId || payment.userId !== payerId || payment.purpose !== "AD_PURCHASE") throw new PaymentError("PAYMENT_PAYER_NOT_AUTHORIZED", "Campaign payment is not available for this payer.");
  const request = await tx.managedMarketingRequest.findUnique({
    where: { id: payment.managedMarketingRequestId },
    select: { publicReference: true, requesterUserId: true, storeId: true, status: true, priceSnapshot: true, taxSnapshot: true, currency: true },
  });
  const store = request ? await tx.store.findUnique({
    where: { id: request.storeId },
    select: { ownerUserId: true, status: true, employeeMemberships: { where: { userId: payerId, status: "ACTIVE" }, select: { permissions: true } } },
  }) : null;
  if (!request || !store || request.requesterUserId !== payerId || (explicitStoreId && explicitStoreId !== request.storeId) ||
    ["SUSPENDED", "DISABLED"].includes(store.status) ||
    (store.ownerUserId !== payerId && !store.employeeMemberships.some(m => membershipAllows(m.permissions, "finance") && membershipAllows(m.permissions, "marketing.funding")))) {
    throw new PaymentError("PAYMENT_PAYER_NOT_AUTHORIZED", "Campaign payment is not available in this store workspace.");
  }
  assertPaymentSubjectIntegrity({ subjectType: "MANAGED_MARKETING_REQUEST", userId: payment.userId, orderId: payment.orderId, marketplaceCheckoutId: payment.marketplaceCheckoutId, marketplaceOrderId: payment.marketplaceOrderId, subscriptionInvoiceId: payment.subscriptionInvoiceId, managedMarketingRequestId: payment.managedMarketingRequestId, managedMarketingRequesterUserId: request.requesterUserId });
  const base = new Prisma.Decimal(request.priceSnapshot);
  const gross = base.add(base.mul(request.taxSnapshot).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP));
  if (!["APPROVED", "SCHEDULED", "RUNNING", "PAUSED", "ENDED", "COMPLETED"].includes(request.status) ||
      request.currency !== "ZAR" || payment.currency !== request.currency || !gross.equals(payment.amount) || gross.lte(0)) {
    throw new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "Campaign approval or committed payment amount is no longer valid.");
  }
  return request.publicReference;
}

async function reserveAttempt(
  payerId: string,
  input: CreateProviderSessionInput,
  callbackUrlFactory: (publicReference: string) => PaymentCallbackUrls,
  adapter: PaymentProviderAdapter,
  expectedScopeVersion?: number | null,
  controlledAcceptanceApproved = false,
) {
  return withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
    const paymentBeforeLock = await tx.payment.findUnique({
      where: { id: input.paymentId },
      include: {
        order: { select: { id: true, orderNumber: true, storeId: true, status: true, priceEstimate: true, paymentDueAt: true, deliveryType: true, pricingSnapshot: true, cashOnDelivery: { select: { cashObligation: true } } } },
        user: { select: { email: true, name: true } },
      },
    });
    if (!paymentBeforeLock) throw new PaymentError("PAYMENT_NOT_FOUND", "Payment was not found.");

    const managedMarketingReference = await assertManagedMarketingPaymentPayable(tx, paymentBeforeLock, payerId, input.storeContextId);
    const isStoreOrder = Boolean(paymentBeforeLock.orderId && paymentBeforeLock.order?.storeId);
    if (isStoreOrder && paymentBeforeLock.orderId && typeof tx.store?.findMany === "function") {
      await resolveParcelWalletFundingAuthorityInTx(tx, {
        orderId: paymentBeforeLock.orderId,
        actorUserId: payerId,
        explicitStoreId: input.storeContextId,
      });
    } else {
      if (input.storeContextId?.trim() && !managedMarketingReference) {
        throw new PaymentError(
          "PAYMENT_PAYER_NOT_AUTHORIZED",
          "Customer parcel payment does not belong to a store workspace.",
        );
      }
      if (paymentBeforeLock.userId !== payerId) {
        throw new PaymentError("PAYMENT_PAYER_NOT_AUTHORIZED", "Payment is not available for this payer.");
      }
      if (paymentBeforeLock.orderId && typeof tx.order?.findUnique === "function") {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${paymentBeforeLock.orderId} FOR UPDATE`);
      }
    }

    assertPaystackCheckout(paymentBeforeLock.provider);
    const actorUser =
      typeof tx.user?.findUnique === "function" && payerId !== paymentBeforeLock.userId
        ? await tx.user.findUnique({
            where: { id: payerId },
            select: { email: true, name: true },
          })
        : paymentBeforeLock.user;
    const effectiveUser = actorUser ?? paymentBeforeLock.user;
    if (!effectiveUser?.email || !validPayerEmail(effectiveUser.email)) {
      throw new PaymentError("PAYMENT_PAYER_EMAIL_REQUIRED", "A valid payer email is required for checkout.");
    }

    const callbackUrls = callbackUrlFactory(paymentBeforeLock.publicReference);
    const description = managedMarketingReference ? `KT Couriers marketing ${managedMarketingReference}`.slice(0, 160) : `KT Couriers order ${paymentBeforeLock.order?.orderNumber ?? paymentBeforeLock.publicReference}`.slice(0, 160);
    const paymentChannel: PaymentChannel = input.channel ?? "CARD";
    const requestHash = attemptHash({
      paymentId: paymentBeforeLock.id,
      provider: input.provider,
      amount: paymentBeforeLock.amount.toFixed(2),
      currency: "ZAR",
      callbackUrls,
      description,
      configurationFingerprint: adapter.checkoutAudit.configurationFingerprint,
      paymentChannel,
    });

    const existing = await tx.paymentAttempt.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) {
      if (existing.paymentId !== paymentBeforeLock.id || existing.requestHash !== requestHash) {
        throw new PaymentError("PAYMENT_ATTEMPT_IDEMPOTENCY_CONFLICT", "Provider-session key was reused for a different request.");
      }
      if (existing.status === "REQUIRES_ACTION" && paymentBeforeLock.order) {
        assertParcelPaymentDeadlineOpen(paymentBeforeLock.order.paymentDueAt);
        if (["CANCELLED", "FAILED", "DELIVERED", "RETURNED"].includes(paymentBeforeLock.order.status)) {
          throw new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "The delivery is no longer payable.");
        }
      }
      return {
        paymentId: paymentBeforeLock.id,
        paymentStatus: paymentBeforeLock.status as PaymentState,
        paymentPublicReference: paymentBeforeLock.publicReference,
        payerUserId: payerId,
        payerEmail: (effectiveUser.email ?? "").trim().toLowerCase(),
        payerName: effectiveUser.name ?? null,
        orderReference: managedMarketingReference ?? paymentBeforeLock.order?.orderNumber ?? paymentBeforeLock.publicReference,
        amount: paymentBeforeLock.amount.toFixed(2),
        currency: "ZAR" as const,
        description,
        attempt: existing,
        requestHash,
        callbackUrls,
        paymentChannel,
        replayed: true,
      };
    }

    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${input.paymentId} FOR UPDATE`);
    const payment = await tx.payment.findUnique({
      where: { id: input.paymentId },
      include: {
        order: { select: { id: true, orderNumber: true, storeId: true, status: true, priceEstimate: true, paymentDueAt: true, deliveryType: true, pricingSnapshot: true, cashOnDelivery: { select: { cashObligation: true } } } },
        user: { select: { email: true, name: true } },
      },
    });
    if (!payment) throw new PaymentError("PAYMENT_NOT_FOUND", "Payment was not found.");
    assertPaystackCheckout(payment.provider);
    await assertManagedMarketingPaymentPayable(tx, payment, payerId, input.storeContextId);
    if (payment.order?.status && ["CANCELLED", "DELIVERED", "RETURNED", "FAILED"].includes(payment.order.status)) {
      throw new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "Order is no longer payable.");
    }
    if (payment.subjectType === "COURIER_ORDER") assertParcelPaymentDeadlineOpen(payment.order?.paymentDueAt);
    if (payment.orderId && typeof tx.parcelCancellationResolution?.findUnique === "function") {
      const cancellationResolution = await tx.parcelCancellationResolution.findUnique({
        where: { orderId: payment.orderId },
        select: { status: true },
      });
      if (cancellationResolution) {
        throw new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "Order has a pending or completed cancellation resolution.");
      }
    }
    if (!(payment.orderId && payment.order?.storeId && typeof tx.store?.findMany === "function") && payment.userId !== payerId) {
      throw new PaymentError("PAYMENT_PAYER_NOT_AUTHORIZED", "Payment is not available for this payer.");
    }
    if (!effectiveUser?.email || !validPayerEmail(effectiveUser.email)) throw new PaymentError("PAYMENT_PAYER_EMAIL_REQUIRED", "A valid payer email is required for checkout.");
    if (payment.amount.toFixed(2) !== paymentBeforeLock.amount.toFixed(2) || payment.currency !== "ZAR") {
      throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment financial identity changed during reservation.");
    }
    const admissionBlock = await newCommerceAdmissionBlockReason(
      payment.subjectType === "MANAGED_MARKETING_REQUEST" ? "ADVERTISING_CHECKOUT"
        : payment.order?.cashOnDelivery?.cashObligation?.gt(0) ? "COD"
        : payment.subjectType !== "COURIER_ORDER" || !payment.orderId ? "MARKETPLACE_CHECKOUT"
          : paymentChannel === "EFT" ? "PARCEL_EFT_CHECKOUT" : "PARCEL_CARD_CHECKOUT",
      {
        db: tx, isQaAcceptance: payment.isQaAcceptance, expectedScopeVersion,
        personalParcel: payment.order?.deliveryType === "PARCEL_DOCUMENT" && !payment.order.storeId && paymentChannel !== "EFT"
          ? { stage: "funding", transaction: tx, pricingSnapshot: payment.order.pricingSnapshot } : undefined,
        admission: controlledAcceptanceApproved && payment.orderId ? {
          controlledSubject: {
            userId: payerId, kind: "COURIER_ORDER", subjectId: payment.orderId,
            amountCents: Math.max(toControlledAcceptanceCents(payment.amount), toControlledAcceptanceCents(payment.order?.priceEstimate)),
            storeIds: payment.order?.storeId ? [payment.order.storeId] : undefined,
          },
        } : undefined,
      },
    );
    if (admissionBlock) throw new PaymentError("PAYMENT_PROVIDER_PRODUCTION_NOT_READY", admissionBlock);
    if (!(["CREATED", "FAILED", "EXPIRED"] as const).includes(payment.status as "CREATED" | "FAILED" | "EXPIRED")) {
      throw new PaymentError("PAYMENT_STATE_TRANSITION_INVALID", "Payment does not permit a new provider attempt.");
    }
    const unresolved = await tx.paymentAttempt.findFirst({
      where: { paymentId: payment.id, status: { in: [...UNRESOLVED_ATTEMPTS] } },
      select: { id: true },
    });
    if (unresolved) throw new PaymentError("PAYMENT_PROVIDER_OUTCOME_UNKNOWN", "Payment already has an unresolved provider attempt.");

    const nextAttemptNumber = payment.latestAttemptNumber + 1;
    const merchantReference = createMerchantReference(payment.publicReference, nextAttemptNumber);
    assertPaymentTransition(payment.status as PaymentState, "PROVIDER_PENDING");
    const updated = await tx.payment.updateMany({
      where: { id: payment.id, version: payment.version },
      data: {
        provider: input.provider,
        status: "PROVIDER_PENDING",
        latestAttemptNumber: nextAttemptNumber,
        version: { increment: 1 },
        failedAt: null,
        expiresAt: null,
      },
    });
    if (updated.count !== 1) throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment reservation lost a concurrent update.", true);

    const attempt = await tx.paymentAttempt.create({
      data: {
        paymentId: payment.id,
        publicReference: newPublicAttemptReference(),
        attemptNumber: nextAttemptNumber,
        provider: input.provider,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        merchantReference,
        status: "RESERVED",
        amount: payment.amount,
        currency: "ZAR",
        providerEnvironment: adapter.checkoutAudit.environment,
        providerProtocolVersion: adapter.checkoutAudit.protocolVersion,
        configurationFingerprint: adapter.checkoutAudit.configurationFingerprint,
        providerCredentialVersion: adapter.checkoutAudit.credentialVersion,
        version: 0,
      },
    });
    await tx.paymentStatusHistory.create({
      data: {
        paymentId: payment.id,
        attemptId: attempt.id,
        fromStatus: payment.status,
        toStatus: "PROVIDER_PENDING",
        reasonCode: "PROVIDER_ATTEMPT_RESERVED",
        actorType: "PAYER",
        actorId: payerId,
        metadata: { provider: input.provider, attemptNumber: nextAttemptNumber },
      },
    });

    return {
      paymentId: payment.id,
      paymentStatus: "PROVIDER_PENDING" as const,
      paymentPublicReference: payment.publicReference,
      payerUserId: payerId,
      payerEmail: (effectiveUser.email ?? "").trim().toLowerCase(),
      payerName: effectiveUser.name ?? null,
      orderReference: managedMarketingReference ?? payment.order?.orderNumber ?? payment.publicReference,
      amount: payment.amount.toFixed(2),
      currency: "ZAR" as const,
      description,
      attempt,
      requestHash,
      callbackUrls,
      paymentChannel,
      replayed: false,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

async function reserveMarketplaceAttempt(
  input: Readonly<{ paymentId: string; idempotencyKey: string; payerEmail: string; guestCheckoutEvidence: boolean; channel?: PaymentChannel }>,
  callbackUrlFactory: (publicReference: string) => PaymentCallbackUrls,
  adapter: PaymentProviderAdapter,
  expectedScopeVersion?: number | null,
  controlledAcceptanceApproved = false,
): Promise<ReservedSession> {
  const db = prisma as any;
  return withPaymentDatabaseRetry(() => db.$transaction(async (tx: any) => {
    // Match reservation expiry's lock order. Registration of an attempt must
    // serialize with release even when HTTP preparation finished earlier.
    const binding = await tx.payment.findUnique({ where: { id: input.paymentId }, select: { marketplaceCheckoutId: true } });
    const checkoutId = binding?.marketplaceCheckoutId;
    if (!checkoutId) throw new PaymentError("PAYMENT_NOT_FOUND", "Marketplace payment was not found.");
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${checkoutId} FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceInventoryReservation" WHERE "checkoutId" = ${checkoutId} ORDER BY "id" FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${input.paymentId} FOR UPDATE`);
    const payment = await tx.payment.findUnique({
      where: { id: input.paymentId },
      include: { marketplaceCheckout: { include: { reservations: currentPaymentReservationQuery } } },
    });
    if (!payment || !payment.marketplaceCheckout) throw new PaymentError("PAYMENT_NOT_FOUND", "Marketplace payment was not found.");
    assertPaymentSubjectIntegrity({ subjectType: payment.subjectType, userId: payment.userId, orderId: payment.orderId, marketplaceCheckoutId: payment.marketplaceCheckoutId, marketplaceOrderId: payment.marketplaceOrderId, checkoutCustomerUserId: payment.marketplaceCheckout.customerUserId, checkoutGuestAccessTokenHash: payment.marketplaceCheckout.guestAccessTokenHash });
    if (payment.subjectType !== "MARKETPLACE_CHECKOUT" || payment.currency !== "ZAR" || !validPayerEmail(input.payerEmail)) throw new PaymentError("PAYMENT_PAYER_EMAIL_REQUIRED", "A valid marketplace payer email is required.");
    if (!payment.marketplaceCheckout.customerUserId && !input.guestCheckoutEvidence) throw new PaymentError("PAYMENT_PAYER_NOT_AUTHORIZED", "Guest checkout ownership evidence is required.");
    assertPaystackCheckout(payment.provider);
    if (payment.marketplaceCheckoutId !== checkoutId || !hasCurrentPaymentReservation(payment.marketplaceCheckout, payment)) {
      throw new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "Inventory is no longer reserved for this payment. Review your checkout.");
    }
    const callbackUrls = callbackUrlFactory(payment.publicReference);
    const description = `KT Couriers marketplace checkout ${payment.marketplaceCheckout.publicReference}`.slice(0, 160);
    const paymentChannel: PaymentChannel = input.channel ?? "CARD";
    const requestHash = attemptHash({ paymentId: payment.id, provider: adapter.code, amount: payment.amount.toFixed(2), currency: "ZAR", callbackUrls, description, configurationFingerprint: adapter.checkoutAudit.configurationFingerprint, paymentChannel });
    const existing = await tx.paymentAttempt.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    const payerUserId = payment.userId ?? `guest:${payment.marketplaceCheckout.id}`;
    if (existing) {
      if (existing.paymentId !== payment.id || existing.requestHash !== requestHash) throw new PaymentError("PAYMENT_ATTEMPT_IDEMPOTENCY_CONFLICT", "Provider-session key was reused for different marketplace evidence.");
      return { paymentId: payment.id, paymentStatus: payment.status as PaymentState, paymentPublicReference: payment.publicReference, payerUserId, payerEmail: input.payerEmail.trim().toLowerCase(), payerName: null, orderReference: payment.marketplaceCheckout.publicReference, amount: payment.amount.toFixed(2), currency: "ZAR", description, attempt: existing, requestHash, callbackUrls, paymentChannel, replayed: true } as ReservedSession;
    }
    if (!payment.isQaAcceptance && paymentChannel === "EFT" && !isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT")) throw new PaymentError("EFT_UNAVAILABLE", "EFT is outside the approved launch scope.");
    if (!payment.isQaAcceptance && payment.marketplaceCheckout.cashRequired?.gt(0) && !isCommercialOperationIncluded("COD")) throw new PaymentError("PAYMENT_PROVIDER_PRODUCTION_NOT_READY", "COD_OUTSIDE_RELEASE_SCOPE");
    const admissionBlock = await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", {
      db: tx, isQaAcceptance: payment.isQaAcceptance, expectedScopeVersion,
      marketplaceChannel: payment.marketplaceCheckout.cashRequired?.gt(0) ? "COD" : paymentChannel === "EFT" ? "EFT" : undefined,
      admission: controlledAcceptanceApproved && payment.userId ? {
        controlledSubject: {
          userId: payment.userId, kind: "MARKETPLACE_CHECKOUT", subjectId: payment.marketplaceCheckoutId,
          amountCents: toControlledAcceptanceCents(payment.marketplaceCheckout.grandTotal),
        },
      } : undefined,
    });
    if (admissionBlock) throw new PaymentError("PAYMENT_PROVIDER_PRODUCTION_NOT_READY", admissionBlock);
    if (!( ["CREATED", "FAILED", "EXPIRED"] as string[]).includes(payment.status)) throw new PaymentError("PAYMENT_STATE_TRANSITION_INVALID", "Marketplace payment does not permit a new provider attempt.");
    const unresolved = await tx.paymentAttempt.findFirst({ where: { paymentId: payment.id, status: { in: [...UNRESOLVED_ATTEMPTS] } }, select: { id: true } });
    if (unresolved) throw new PaymentError("PAYMENT_PROVIDER_OUTCOME_UNKNOWN", "Marketplace payment already has an unresolved provider attempt.");
    const nextAttemptNumber = payment.latestAttemptNumber + 1;
    const merchantReference = createMerchantReference(payment.publicReference, nextAttemptNumber);
    assertPaymentTransition(payment.status as PaymentState, "PROVIDER_PENDING");
    const updated = await tx.payment.updateMany({ where: { id: payment.id, version: payment.version, status: payment.status }, data: { provider: adapter.code, status: "PROVIDER_PENDING", latestAttemptNumber: nextAttemptNumber, version: { increment: 1 }, failedAt: null, expiresAt: null } });
    if (updated.count !== 1) throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Marketplace payment reservation lost a concurrent update.", true);
    const attempt = await tx.paymentAttempt.create({ data: { paymentId: payment.id, publicReference: newPublicAttemptReference(), attemptNumber: nextAttemptNumber, provider: adapter.code, idempotencyKey: input.idempotencyKey, requestHash, merchantReference, status: "RESERVED", amount: payment.amount, currency: "ZAR", providerEnvironment: adapter.checkoutAudit.environment, providerProtocolVersion: adapter.checkoutAudit.protocolVersion, configurationFingerprint: adapter.checkoutAudit.configurationFingerprint, providerCredentialVersion: adapter.checkoutAudit.credentialVersion, version: 0 } });
    await tx.paymentStatusHistory.create({ data: { paymentId: payment.id, attemptId: attempt.id, fromStatus: payment.status, toStatus: "PROVIDER_PENDING", reasonCode: "MARKETPLACE_PROVIDER_ATTEMPT_RESERVED", actorType: payment.userId ? "PAYER" : "SYSTEM", actorId: payment.userId, metadata: { provider: adapter.code, attemptNumber: nextAttemptNumber, checkoutReference: payment.marketplaceCheckout.publicReference, paymentChannel } } });
    return { paymentId: payment.id, paymentStatus: "PROVIDER_PENDING", paymentPublicReference: payment.publicReference, payerUserId, payerEmail: input.payerEmail.trim().toLowerCase(), payerName: null, orderReference: payment.marketplaceCheckout.publicReference, amount: payment.amount.toFixed(2), currency: "ZAR", description, attempt, requestHash, callbackUrls, paymentChannel, replayed: false } as ReservedSession;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

async function markAttemptRequesting(attemptId: string): Promise<void> {
  await withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PaymentAttempt" WHERE "id" = ${attemptId} FOR UPDATE`);
    const attempt = await tx.paymentAttempt.findUnique({ where: { id: attemptId } });
    if (!attempt) throw new PaymentError("PAYMENT_ATTEMPT_NOT_FOUND", "Payment attempt was not found.");
    if (attempt.status !== "RESERVED") {
      throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Provider attempt changed before the request could be sent. Refresh the payment status.", true);
    }
    assertPaymentAttemptTransition("RESERVED", "REQUESTING");
    const updated = await tx.paymentAttempt.updateMany({
      where: { id: attempt.id, version: attempt.version, status: "RESERVED" },
      data: { status: "REQUESTING", startedAt: new Date(), version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment attempt request marker lost a concurrent update.", true);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

type FinalOutcome =
  | { kind: "result"; result: ValidatedProviderResult }
  | { kind: "error"; error: NormalizedProviderError };

function outcomeAttemptStatus(outcome: FinalOutcome): PaymentAttemptState {
  if (outcome.kind === "error") return outcome.error.definitive ? "FAILED" : "UNKNOWN";
  if (!outcome.result.definitive && ["FAILED", "CANCELLED", "EXPIRED", "UNKNOWN"].includes(outcome.result.status)) return "UNKNOWN";
  return outcome.result.status;
}

function paymentTargetForAttempt(status: PaymentAttemptState): PaymentState {
  switch (status) {
    case "REQUIRES_ACTION": return "REQUIRES_ACTION";
    case "PROCESSING":
    case "UNKNOWN": return "PROCESSING";
    case "SUCCEEDED": return "SUCCEEDED";
    case "FAILED": return "FAILED";
    case "CANCELLED": return "CANCELLED";
    case "EXPIRED": return "EXPIRED";
    default: throw new PaymentError("PAYMENT_PROVIDER_RESPONSE_INVALID", "Provider result cannot finalize this attempt.");
  }
}

async function finalizeAttempt(
  reservation: ReservedSession,
  request: ProviderCheckoutSessionInput,
  outcome: FinalOutcome,
): Promise<ProviderSessionDto> {
  try {
    return await withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${reservation.paymentId} FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PaymentAttempt" WHERE "id" = ${reservation.attempt.id} FOR UPDATE`);
    const [payment, attempt] = await Promise.all([
      tx.payment.findUnique({ where: { id: reservation.paymentId } }),
      tx.paymentAttempt.findUnique({ where: { id: reservation.attempt.id } }),
    ]);
    if (!payment) throw new PaymentError("PAYMENT_NOT_FOUND", "Payment was not found during provider finalization.");
    if (!attempt) throw new PaymentError("PAYMENT_ATTEMPT_NOT_FOUND", "Payment attempt was not found during provider finalization.");

    if (attempt.provider !== "PAYSTACK") {
      throw new PaymentError("PAYMENT_PROVIDER_NOT_SUPPORTED", "A Paystack payment attempt is required.");
    }
    const reportedAttemptStatus = outcomeAttemptStatus(outcome);
    // Provider Verify success during session recovery is not a posted receipt.
    // Only the signed verified-event authority may mark payment SUCCEEDED,
    // post the receipt, consume wallet funds and activate COD.
    const providerSuccessAwaitingLedger = reportedAttemptStatus === "SUCCEEDED";
    const targetAttemptStatus = providerSuccessAwaitingLedger ? "PROCESSING" : reportedAttemptStatus;
    const targetPaymentStatus = paymentTargetForAttempt(targetAttemptStatus);
    if (!["RESERVED", "REQUESTING"].includes(attempt.status)) {
      // A signed webhook can win the race against session initialization.
      // Preserve a fully journaled success rather than treating its normal
      // terminal state as a conflicting checkout-session response.
      if (attempt.status === "SUCCEEDED" && payment.status === "SUCCEEDED" && payment.successLedgerJournalId) {
        return sessionDto({ paymentId: payment.id, paymentStatus: payment.status, attempt, replayed: true });
      }
      if (attempt.status === targetAttemptStatus) return sessionDto({ paymentId: payment.id, paymentStatus: payment.status, attempt, replayed: true });
      throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment attempt was finalized with an incompatible result.");
    }
    if (attempt.paymentId !== payment.id || attempt.requestHash !== reservation.requestHash) {
      throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment attempt identity does not match its reservation.");
    }

    assertPaymentAttemptTransition(attempt.status as PaymentAttemptState, targetAttemptStatus);
    const now = new Date();
    const result = outcome.kind === "result" ? outcome.result : null;
    const failure = outcome.kind === "error"
      ? outcome.error
      : targetAttemptStatus === "FAILED"
        ? definitiveProviderError("DECLINED", result?.providerStatusCode ?? "PROVIDER_REJECTED")
        : null;
    const requestSnapshot = sanitizeProviderSnapshot({
      provider: attempt.provider,
      environment: attempt.providerEnvironment,
      merchantReference: request.merchantReference,
      paymentPublicReference: request.paymentPublicReference,
      amount: request.amount,
      currency: request.currency,
      customerReference: request.customerReference,
      orderReference: request.orderReference,
      returnRouteId: reservation.callbackUrls.returnRouteId,
      cancelRouteId: reservation.callbackUrls.cancelRouteId,
      notificationRouteId: reservation.callbackUrls.notificationRouteId,
      description: request.description,
      paymentChannel: request.paymentChannel ?? "CARD",
      fieldVersion: attempt.providerProtocolVersion,
      configurationFingerprint: attempt.configurationFingerprint,
      policyVersion: PAYMENT_SESSION_POLICY_VERSION,
    });
    const resultSnapshot = sanitizeProviderSnapshot(result ? {
      status: result.status,
      providerReference: result.providerReference ?? null,
      providerStatusCode: result.providerStatusCode ?? null,
      providerTimestamp: result.providerTimestamp?.toISOString() ?? null,
      customerActionType: result.customerAction?.type ?? null,
      definitive: result.definitive,
      metadata: result.safeMetadata ?? null,
    } : {
      category: failure?.category ?? "UNKNOWN_OUTCOME",
      code: failure?.code ?? "PROVIDER_OUTCOME_UNKNOWN",
      definitive: failure?.definitive ?? false,
    });

    const attemptUpdate = await tx.paymentAttempt.updateMany({
      where: { id: attempt.id, version: attempt.version, status: attempt.status },
      data: {
        status: targetAttemptStatus,
        providerReference: result?.providerReference ?? attempt.providerReference,
        redirectUrl: result?.customerAction?.type === "REDIRECT_GET" ? result.customerAction.url : null,
        checkoutActionType: result?.customerAction?.type ?? null,
        checkoutPreparedAt: result?.customerAction ? now : null,
        expiresAt: result?.customerAction?.expiresAt ? new Date(result.customerAction.expiresAt) : null,
        providerStatusCode: result?.providerStatusCode ?? null,
        failureCategory: failure?.category ?? (targetAttemptStatus === "UNKNOWN" ? "UNKNOWN_OUTCOME" : null),
        failureCode: failure?.code ?? (targetAttemptStatus === "UNKNOWN" ? "PROVIDER_OUTCOME_UNKNOWN" : null),
        failureMessage: failure?.operatorMessage ?? (targetAttemptStatus === "UNKNOWN" ? "Provider outcome requires later reconciliation." : null),
        requestSnapshot: requestSnapshot as Prisma.InputJsonValue,
        resultSnapshot: resultSnapshot as Prisma.InputJsonValue,
        completedAt: ["REQUIRES_ACTION", "PROCESSING", "UNKNOWN"].includes(targetAttemptStatus) ? null : now,
        version: { increment: 1 },
      },
    });
    if (attemptUpdate.count !== 1) throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment attempt finalization lost a concurrent update.", true);

    const fromPaymentStatus = payment.status as PaymentState;
    if (fromPaymentStatus !== "PROVIDER_PENDING") {
      throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment is not in the reserved provider state.");
    }
    const historyRows: Array<{
      paymentId: string;
      attemptId: string;
      fromStatus: PaymentState;
      toStatus: PaymentState;
      reasonCode: string;
      actorType: "PROVIDER";
      metadata: { provider: string };
    }> = [];
    assertPaymentTransition(fromPaymentStatus, targetPaymentStatus);
    historyRows.push({
      paymentId: payment.id,
      attemptId: attempt.id,
      fromStatus: fromPaymentStatus,
      toStatus: targetPaymentStatus,
      reasonCode: providerSuccessAwaitingLedger
        ? "PROVIDER_SUCCESS_AWAITING_RECEIPT" : "PROVIDER_" + targetAttemptStatus,
      actorType: "PROVIDER",
      metadata: { provider: attempt.provider },
    });

    const paymentUpdate = await tx.payment.updateMany({
      where: { id: payment.id, version: payment.version, status: payment.status },
      data: {
        status: targetPaymentStatus,
        version: { increment: 1 },
        expiresAt: result?.customerAction?.expiresAt ? new Date(result.customerAction.expiresAt) : null,
        succeededAt: null,
        failedAt: targetPaymentStatus === "FAILED" ? now : null,
        cancelledAt: targetPaymentStatus === "CANCELLED" ? now : null,
        ...(providerSuccessAwaitingLedger ? { reconciliationStatus: "REQUIRED" as const } : {}),
      },
    });
    if (paymentUpdate.count !== 1) throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment finalization lost a concurrent update.", true);
    await tx.paymentStatusHistory.createMany({ data: historyRows });
    if (providerSuccessAwaitingLedger) {
      await openPaymentReconciliationCaseWithinTransaction(tx, {
        paymentId: payment.id,
        attemptId: attempt.id,
        provider: attempt.provider,
        reason: "PROVIDER_CONFIRMATION_UNAVAILABLE",
        safeEvidence: {
          attemptReference: attempt.publicReference ?? "",
          providerStatusCode: result?.providerStatusCode ?? "success",
          providerSuccessUnsettled: true,
        },
      });
    }

    const finalized = await tx.paymentAttempt.findUnique({ where: { id: attempt.id } });
    if (!finalized) throw new PaymentError("PAYMENT_ATTEMPT_NOT_FOUND", "Finalized payment attempt could not be read.");
    return sessionDto({ paymentId: payment.id, paymentStatus: targetPaymentStatus, attempt: finalized, replayed: false });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  } catch (error) {
    if ((error as { code?: string })?.code === "P2002") {
      throw new PaymentError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "Provider reference is already associated with another attempt.");
    }
    throw error;
  }
}

async function callProviderWithTimeout(
  adapter: PaymentProviderAdapter,
  input: ProviderCheckoutSessionInput,
  attemptId: string,
  timeoutMs: number,
): Promise<ProviderCheckoutSessionResult> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      const error = new Error("Provider call timed out.");
      error.name = "AbortError";
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      adapter.createCheckoutSession(input, Object.freeze({ signal: controller.signal, correlationId: attemptId, timeoutMs, freshAttempt: true })),
      timeoutPromise,
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function createProviderCheckoutSession(
  payer: Readonly<{ id: string }>,
  rawInput: CreateProviderSessionInput,
  dependencies: SessionDependencies = {},
): Promise<ProviderSessionDto> {
  const parsed = CreateProviderSessionSchema.safeParse(rawInput);
  if (!parsed.success) throw new PaymentError("PAYMENT_METADATA_INVALID", "Provider-session request is invalid.");

  const callbackUrlFactory = dependencies.callbackUrls ?? buildServerPaymentCallbackUrls;
  const registry = dependencies.registry ?? (await resolveRegistryForPayment(parsed.data.paymentId, payer.id));
  // Configuration and the Phase 11 production lock are resolved before a
  // reservation so an unavailable provider never consumes an attempt number.
  const adapter = registry.getAdapter(parsed.data.provider);
  const requestedChannel: PaymentChannel = parsed.data.channel ?? "CARD";
  if (
    requestedChannel === "EFT" &&
    parsed.data.provider === "PAYSTACK" &&
    !dependencies.registry &&
    !isPaystackEftChannelApproved()
  ) {
    throw new PaymentError(
      "EFT_UNAVAILABLE",
      "Paystack EFT channel is not enabled on this merchant account.",
    );
  }

  let reservation: Awaited<ReturnType<typeof reserveAttempt>>;
  try {
    reservation = await reserveAttempt(payer.id, parsed.data, callbackUrlFactory, adapter, registry.launchScopeVersion, registry.controlledAcceptanceApproved);
  } catch (error) {
    if ((error as { code?: string })?.code !== "P2002") throw error;
    reservation = await reserveAttempt(payer.id, parsed.data, callbackUrlFactory, adapter, registry.launchScopeVersion, registry.controlledAcceptanceApproved);
  }
  if (reservation.replayed) {
    return sessionDto({
      paymentId: reservation.paymentId,
      paymentStatus: reservation.paymentStatus,
      attempt: reservation.attempt,
      replayed: true,
    });
  }

  const request = providerRequestInput(reservation as ReservedSession);
  await markAttemptRequesting(reservation.attempt.id);
  try {
    const rawResult = await callProviderWithTimeout(
      adapter,
      request,
      reservation.attempt.id,
      Math.min(Math.max(dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100), 30_000),
    );
    return finalizeAttempt(reservation as ReservedSession, request, {
      kind: "result",
      result: validateProviderResult(rawResult, adapter),
    });
  } catch (error) {
    const normalized = normalizeCheckoutInitiationError(error);
    return finalizeAttempt(reservation as ReservedSession, request, { kind: "error", error: normalized });
  }
}

/** Phase 11 marketplace entry point; signing and provider calls stay in the existing adapter. */
export async function createMarketplaceProviderCheckoutSession(
  input: Readonly<{ paymentId: string; idempotencyKey: string; payerEmail: string; guestCheckoutEvidence: boolean; channel?: PaymentChannel }>,
  dependencies: SessionDependencies = {},
): Promise<ProviderSessionDto> {
  const callbackUrlFactory = dependencies.callbackUrls ?? buildServerMarketplacePaymentCallbackUrls;
  const registry = dependencies.registry ?? (await resolveRegistryForPayment(input.paymentId));
  const adapter = registry.getAdapter("PAYSTACK");
  if ((input.channel ?? "CARD") === "EFT" && !dependencies.registry && !isPaystackEftChannelApproved()) {
    throw new PaymentError("EFT_UNAVAILABLE", "Paystack EFT channel is not enabled on this merchant account.");
  }
  const reservation = await reserveMarketplaceAttempt(input, callbackUrlFactory, adapter, registry.launchScopeVersion, registry.controlledAcceptanceApproved);
  if (reservation.replayed) return sessionDto({ paymentId: reservation.paymentId, paymentStatus: reservation.paymentStatus, attempt: reservation.attempt, replayed: true });
  const request = providerRequestInput(reservation);
  await markAttemptRequesting(reservation.attempt.id);
  try {
    const rawResult = await callProviderWithTimeout(adapter, request, reservation.attempt.id, Math.min(Math.max(dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100), 30_000));
    return finalizeAttempt(reservation, request, { kind: "result", result: validateProviderResult(rawResult, adapter) });
  } catch (error) {
    const normalized = normalizeCheckoutInitiationError(error);
    return finalizeAttempt(reservation, request, { kind: "error", error: normalized });
  }
}
