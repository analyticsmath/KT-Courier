import { recordMarketplacePaymentAdminAlertInTx } from "@/lib/notifications/marketplace-admin-alerts";
import { marketplaceFreshAdmissionReason } from "@/lib/marketplace-checkout/fresh-commerce-admission";
import type { PaymentChannel } from "@/lib/payments/providers/payment-provider-adapter";
import type { NewCommerceAdmissionContext } from "@/lib/runtime/new-commerce-admission.server";
import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import type { PaymentSummaryDto } from "@/lib/dto/payment.dto";
import { LedgerMoney } from "@/lib/ledger/money";
import { PaymentError } from "@/lib/payments/errors";
import { canonicalPaymentHash } from "@/lib/payments/hash";
import { toPaymentSummaryDto } from "@/lib/payments/payment-dto-mappers";
import { PAYMENT_POLICY_VERSION } from "@/lib/payments/types";
import { withPaymentDatabaseRetry } from "@/lib/payments/retry";
import { PrepareOrderPaymentSchema, type PrepareOrderPaymentInput } from "@/lib/validation/payments";
import { resolveOrderPaymentSubject, type ResolvedOrderPaymentSubject } from "./payment-subject.service";
import { assertMarketplacePaymentPlanTotals } from "@/lib/marketplace-checkout/payment-plan";
import { assertPaymentSubjectIntegrity, marketplacePaymentSubject } from "@/lib/payments/payment-subject-policy";
import {
  buildCanonicalOrderPaymentPreparationIntent,
  type CanonicalOrderPaymentPreparationIntent,
  consumeWalletSpendWithinTransaction,
  getWalletSpendableBalance,
  matchesOrderPaymentPreparationReplay,
  reserveWalletSpendWithinTransaction,
  resolveWalletSpendBreakdown,
  spendWalletForParcelOrderWithinTransaction,
} from "./wallet-spending.service";
import {
  emitAdminAlertNonBlocking,
  type AdminAlertEventInput,
} from "@/lib/notifications/admin-alert-dispatch.service";

const SUCCEEDED_STATUS = "SUCCEEDED" as const;

const PAYMENT_SUMMARY_INCLUDE = {
  order: { select: { id: true, orderNumber: true } },
  user: { select: { id: true, name: true } },
} as const;

function newPublicPaymentReference(): string {
  return `pay_${randomBytes(18).toString("base64url")}`;
}

async function replayAfterUniqueRace(
  idempotencyKey: string,
  intent: CanonicalOrderPaymentPreparationIntent,
): Promise<PaymentSummaryDto | null> {
  const winner = await prisma.payment.findUnique({
    where: { creationIdempotencyKey: idempotencyKey },
    include: PAYMENT_SUMMARY_INCLUDE,
  });
  if (!winner) return null;
  if (!matchesOrderPaymentPreparationReplay(winner, intent, idempotencyKey)) {
    throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Payment preparation key was reused for a different request.");
  }
  return toPaymentSummaryDto(winner);
}

export async function prepareOrderPayment(
  payer: Readonly<{ id: string; email?: string }>,
  rawInput: PrepareOrderPaymentInput,
  admission?: NewCommerceAdmissionContext,
): Promise<PaymentSummaryDto> {
  const parsed = PrepareOrderPaymentSchema.safeParse(rawInput);
  if (!parsed.success) throw new PaymentError("PAYMENT_METADATA_INVALID", "Payment preparation request is invalid.");
  if (!payer.email || payer.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payer.email)) {
    throw new PaymentError("PAYMENT_PAYER_EMAIL_REQUIRED", "A valid payer email is required to prepare secure payment checkout.");
  }

  let subject: ResolvedOrderPaymentSubject;
  const explicitStoreId = parsed.data.storeContextId?.trim() || null;
  try {
    subject = await resolveOrderPaymentSubject(parsed.data.orderId, payer.id, prisma, {
      explicitStoreId,
    });
  } catch (error) {
    if (error instanceof PaymentError && error.code === "PAYMENT_ORDER_ALREADY_PAID") {
      const committed = await prisma.payment?.findUnique?.({
        where: { creationIdempotencyKey: parsed.data.idempotencyKey },
        include: PAYMENT_SUMMARY_INCLUDE,
      });
      if (committed) {
        const meta =
          committed.metadata && typeof committed.metadata === "object" && !Array.isArray(committed.metadata)
            ? (committed.metadata as Record<string, unknown>)
            : null;
        const payableStr =
          meta?.walletSplit === true && typeof meta.totalPayableAmount === "string"
            ? meta.totalPayableAmount
            : committed.amount.toFixed(2);
        const replayIntent = buildCanonicalOrderPaymentPreparationIntent(
          {
            subjectType: "ORDER",
            subjectId: parsed.data.orderId,
            payerUserId: payer.id,
            storeId: meta?.walletOwnerType === "STORE" && typeof meta.walletOwnerId === "string" ? meta.walletOwnerId : null,
            walletOwnerType: meta?.walletOwnerType === "STORE" ? "STORE" : "CUSTOMER",
            walletOwnerId: meta?.walletOwnerType === "STORE" && typeof meta.walletOwnerId === "string" ? meta.walletOwnerId : payer.id,
            currency: "ZAR",
            amount: LedgerMoney.parse(payableStr),
          },
          parsed.data.walletAmount,
        );
        if (!matchesOrderPaymentPreparationReplay(committed, replayIntent, parsed.data.idempotencyKey)) {
          throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Payment preparation key was reused for a different request.");
        }
        return toPaymentSummaryDto(committed);
      }
    }
    throw error;
  }

  const preparationIntent = buildCanonicalOrderPaymentPreparationIntent(subject, parsed.data.walletAmount);
  const requestHash = preparationIntent.requestHash;
  const postCommitAlerts: AdminAlertEventInput[] = [];

  try {
    const prepared = await withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
      postCommitAlerts.length = 0;
      const existing = await tx.payment.findUnique({
        where: { creationIdempotencyKey: parsed.data.idempotencyKey },
        include: PAYMENT_SUMMARY_INCLUDE,
      });
      if (existing) {
        if (!matchesOrderPaymentPreparationReplay(existing, preparationIntent, parsed.data.idempotencyKey)) {
          throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Payment preparation key was reused for a different request.");
        }
        return toPaymentSummaryDto(existing);
      }

      if (parsed.data.walletAmount && parsed.data.walletAmount !== "0.00") {
        const walletPayment = await spendWalletForParcelOrderWithinTransaction(tx, {
          payer,
          orderId: parsed.data.orderId,
          idempotencyKey: parsed.data.idempotencyKey,
          walletAmount: parsed.data.walletAmount,
          explicitStoreId,
          preparationIntent,
          admission,
          onAdminAlert: (alert) => {
            postCommitAlerts.push(alert);
          },
        });
        if (walletPayment) return walletPayment;
      }

      const existingForOrder = await tx.payment.findUnique({
        where: { orderId: subject.subjectId },
        include: PAYMENT_SUMMARY_INCLUDE,
      });
      if (existingForOrder) {
        throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Order already has a payment under a different preparation key.");
      }

      const succeeded = await tx.payment.findFirst({
        where: { orderId: subject.subjectId, status: SUCCEEDED_STATUS },
        select: { id: true },
      });
      if (succeeded) throw new PaymentError("PAYMENT_ORDER_ALREADY_PAID", "Order already has a successful payment.");

      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${subject.subjectId} FOR UPDATE`;
      const freshSubject = await resolveOrderPaymentSubject(subject.subjectId, payer.id, tx, {
        explicitStoreId,
      });
      if (
        !freshSubject.amount.equals(subject.amount) ||
        freshSubject.currency !== subject.currency ||
        freshSubject.walletOwnerType !== subject.walletOwnerType ||
        freshSubject.walletOwnerId !== subject.walletOwnerId
      ) {
        throw new PaymentError("PAYMENT_CONCURRENCY_CONFLICT", "Payment policy changed. Reload before preparing payment.");
      }
      if (freshSubject.amount.toDecimal().lt("1.00")) throw new PaymentError("PAYMENT_INVALID_AMOUNT", "Paystack requires at least R1.00. Pay the entire amount with wallet or choose another order.");
      const qaOrder =
        typeof tx.order?.findUnique === "function"
          ? await tx.order.findUnique({ where: { id: subject.subjectId }, select: { isQaAcceptance: true, qaAcceptanceRunId: true } })
          : null;
      const payment = await tx.payment.create({
        data: {
          publicReference: newPublicPaymentReference(),
          orderId: subject.subjectId,
          userId: subject.payerUserId,
          subjectType: "COURIER_ORDER",
          provider: null,
          purpose: "ORDER",
          status: "CREATED",
          amount: subject.amount.toDecimal(),
          currency: "ZAR",
          creationIdempotencyKey: parsed.data.idempotencyKey,
          creationRequestHash: requestHash,
          version: 0,
          latestAttemptNumber: 0,
          isQaAcceptance: Boolean(qaOrder?.isQaAcceptance),
          qaAcceptanceRunId: qaOrder?.qaAcceptanceRunId ?? null,
          metadata: {
            subjectType: "ORDER",
            policyVersion: PAYMENT_POLICY_VERSION,
            ...(freshSubject.walletOwnerType === "STORE"
              ? {
                  walletOwnerType: "STORE",
                  walletOwnerId: freshSubject.walletOwnerId,
                  actingActorUserId: payer.id,
                }
              : {}),
          },
        },
        include: PAYMENT_SUMMARY_INCLUDE,
      });
      await tx.paymentStatusHistory.create({
        data: {
          paymentId: payment.id,
          fromStatus: null,
          toStatus: "CREATED",
          reasonCode: "PAYMENT_PREPARED",
          actorType: "PAYER",
          actorId: payer.id,
          metadata: { policyVersion: PAYMENT_POLICY_VERSION },
        },
      });
      return toPaymentSummaryDto(payment);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    for (const alert of postCommitAlerts) {
      void emitAdminAlertNonBlocking(alert);
    }
    return prepared;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const replay = await replayAfterUniqueRace(parsed.data.idempotencyKey, preparationIntent);
      if (replay) return replay;
      const orderWinner = await prisma.payment.findUnique({
        where: { orderId: subject.subjectId },
        include: PAYMENT_SUMMARY_INCLUDE,
      });
      if (orderWinner) throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Order already has a payment under a different preparation key.");
    }
    throw error;
  }
}

export type MarketplacePaymentPreparationCommand = Readonly<{
  checkoutId: string;
  checkoutReference: string;
  amount: string;
  currency: "ZAR";
  commercialFingerprint: string;
  payerEmail: string;
  customerUserId?: string | null;
  guestAccessTokenHash?: string | null;
  operationId: string;
  walletAmount?: string | null;
  admission?: NewCommerceAdmissionContext;
  channel?: PaymentChannel;
}>;

export async function prepareMarketplacePayment(command: MarketplacePaymentPreparationCommand): Promise<MarketplacePreparedPayment> {
  return prepareMarketplaceCheckoutPayment(
    {
      checkoutId: command.checkoutId,
      checkoutReference: command.checkoutReference,
      amount: command.amount,
      currency: command.currency,
      commercialFingerprint: command.commercialFingerprint,
      operationId: command.operationId,
      walletAmount: command.walletAmount,
      admission: command.admission,
      channel: command.channel,
    },
    {
      subjectType: "MARKETPLACE_CHECKOUT",
      subjectId: command.checkoutId,
      customerUserId: command.customerUserId,
      guestAccessTokenHash: command.guestAccessTokenHash,
    },
  );
}


/**
 * Phase 10 marketplace entry point. It reuses the Payment aggregate,
 * idempotency and history policy while deliberately omitting Order creation.
 */
export type MarketplacePreparedPayment = Readonly<{
  id: string;
  publicReference: string;
  amount: string;
  currency: "ZAR";
  replayed: boolean;
  walletSettled?: boolean;
}>;

export async function prepareMarketplaceCheckoutPayment(
  command: Readonly<{
    checkoutId: string;
    checkoutReference: string;
    amount: string;
    currency: "ZAR";
    commercialFingerprint: string;
    operationId: string;
    walletAmount?: string | null;
    admission?: NewCommerceAdmissionContext;
    channel?: PaymentChannel;
  }>,
  subject: Readonly<{
    subjectType: "MARKETPLACE_CHECKOUT";
    subjectId: string;
    customerUserId?: string | null;
    guestAccessTokenHash?: string | null;
  }>,
): Promise<MarketplacePreparedPayment> {
  const paymentSubject = marketplacePaymentSubject({
    checkoutId: command.checkoutId,
    customerUserId: subject.customerUserId ?? null,
    guestAccessTokenHash: subject.guestAccessTokenHash ?? null,
  });
  const requestHash = canonicalPaymentHash({
    subjectType: subject.subjectType,
    subjectId: subject.subjectId,
    amount: command.amount,
    currency: command.currency,
    commercialFingerprint: command.commercialFingerprint,
    policyVersion: PAYMENT_POLICY_VERSION,
    walletAmount: command.walletAmount ?? null,
    fundingSource: command.walletAmount && command.walletAmount !== "0.00" ? "WALLET_OR_SPLIT" : "CARD_OR_DIRECT",
  });
  return withPaymentDatabaseRetry(() => prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${command.checkoutId} FOR UPDATE`);
    const checkout = await tx.marketplaceCheckout.findUnique({ where: { id: command.checkoutId }, select: { id: true, publicReference: true, customerUserId: true, guestAccessTokenHash: true, acceptedFingerprint: true, grandTotal: true, digitalRequired: true, cashRequired: true, currency: true, status: true, isQaAcceptance: true, qaAcceptanceRunId: true, storeGroups: true } });
    if (!checkout || checkout.publicReference !== command.checkoutReference || checkout.acceptedFingerprint !== command.commercialFingerprint || checkout.currency !== "ZAR" || (checkout.digitalRequired ?? checkout.grandTotal).toFixed(2) !== command.amount) {
      throw new PaymentError("PAYMENT_METADATA_INVALID", "Marketplace checkout evidence changed before payment preparation.");
    }
    assertPaymentSubjectIntegrity({
      ...paymentSubject,
      checkoutCustomerUserId: checkout.customerUserId,
      checkoutGuestAccessTokenHash: checkout.guestAccessTokenHash,
    });
    const existing = await tx.payment.findUnique({ where: { creationIdempotencyKey: command.operationId } });
    if (existing) {
      if (existing.creationRequestHash !== requestHash) throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Payment preparation key was reused for different marketplace evidence.");
      return Object.freeze({ id: existing.id, publicReference: existing.publicReference, amount: existing.amount.toFixed(2), currency: "ZAR" as const, replayed: true, walletSettled: existing.status === "SUCCEEDED" && existing.provider === "MANUAL" });
    }
    const existingCheckoutPayment = await tx.payment.findUnique({ where: { marketplaceCheckoutId: command.checkoutId } });
    if (existingCheckoutPayment) throw new PaymentError("PAYMENT_IDEMPOTENCY_CONFLICT", "Marketplace checkout already has a payment under a different operation.");
    const freshBlock = await marketplaceFreshAdmissionReason(tx, checkout, command.admission, command.channel);
    if (freshBlock) throw new PaymentError("PAYMENT_PROVIDER_PRODUCTION_NOT_READY", freshBlock);
    // Expiry and preparation serialize on the checkout. A stale outer HTTP
    // read can never create a fresh payment after reservation release wins.
    const reservation = await tx.marketplaceInventoryReservation.findFirst({ where: { checkoutId: checkout.id, status: { in: ["ACTIVE", "PAYMENT_PENDING_HOLD"] }, commercialFingerprint: command.commercialFingerprint, expiresAt: { gt: new Date() } } });
    if (!["RESERVED", "PAYMENT_PREPARING", "PAYMENT_PENDING"].includes(checkout.status) || !reservation) throw new PaymentError("PAYMENT_METADATA_INVALID", "An unexpired accepted inventory reservation is required before creating a marketplace payment.");
    assertMarketplacePaymentPlanTotals({ grandTotal: checkout.grandTotal.toFixed(2), digitalRequired: checkout.digitalRequired?.toFixed(2), cashRequired: checkout.cashRequired.toFixed(2), groups: checkout.storeGroups.map(group => ({ ...group, groupTotal: group.groupTotal.toFixed(2) })) });

    // Handle customer wallet spend (full or partial)
    if (command.walletAmount && command.walletAmount !== "0.00") {
      if (!subject.customerUserId) {
        throw new PaymentError("PAYMENT_METADATA_INVALID", "Guest checkout cannot use customer wallet balance.");
      }
      const owner = { ownerType: "CUSTOMER" as const, ownerId: subject.customerUserId };
      const walletBalance = await getWalletSpendableBalance(tx, owner);
      const breakdown = resolveWalletSpendBreakdown({
        payableAmount: command.amount,
        availableBalance: walletBalance.availableAmount,
        requestedWalletAmount: command.walletAmount,
      });

      const now = new Date();
      const publicReference = newPublicPaymentReference();

      if (breakdown.mode === "WALLET_ONLY") {
        // Immediate full wallet settlement
        const consume = await consumeWalletSpendWithinTransaction(tx, {
          owner,
          amount: command.amount,
          operationId: command.operationId,
          subject: {
            subjectType: "MARKETPLACE_CHECKOUT",
            subjectId: command.checkoutId,
            subjectReference: command.checkoutReference,
          },
          fromReserved: false,
          correlationId: publicReference,
          actorUserId: subject.customerUserId,
        });

        const payment = await tx.payment.create({
          data: {
            publicReference,
            subjectType: "MARKETPLACE_CHECKOUT",
            marketplaceCheckoutId: command.checkoutId,
            orderId: null,
            userId: subject.customerUserId,
            provider: "MANUAL",
            purpose: "ORDER",
            status: SUCCEEDED_STATUS,
            amount: new Prisma.Decimal(command.amount),
            currency: "ZAR",
            creationIdempotencyKey: command.operationId,
            creationRequestHash: requestHash,
            version: 1,
            latestAttemptNumber: 0,
            isQaAcceptance: Boolean(checkout.isQaAcceptance),
            qaAcceptanceRunId: checkout.qaAcceptanceRunId ?? null,
            successLedgerJournalId: consume.journalId,
            succeededAt: now,
            metadata: {
              subjectType: "MARKETPLACE_CHECKOUT",
              checkoutReference: command.checkoutReference,
              commercialFingerprint: command.commercialFingerprint,
              policyVersion: PAYMENT_POLICY_VERSION,
              walletSettled: true,
              walletAmount: command.amount,
              walletJournalId: consume.journalId,
              walletOwnerType: "CUSTOMER",
              walletOwnerId: subject.customerUserId,
            },
          },
        });

        await tx.marketplaceInventoryReservation.update({ where: { id: reservation.id }, data: { status: "PAYMENT_PENDING_HOLD", paymentId: payment.id } });
        await tx.marketplaceCheckout.update({ where: { id: checkout.id }, data: { status: "PAYMENT_CONFIRMED" } });
        await tx.paymentStatusHistory.create({
          data: {
            paymentId: payment.id,
            fromStatus: null,
            toStatus: "SUCCEEDED",
            reasonCode: "MARKETPLACE_WALLET_FULL_PAYMENT",
            actorType: "PAYER",
            actorId: subject.customerUserId,
            metadata: { checkoutReference: command.checkoutReference, commercialFingerprint: command.commercialFingerprint },
          },
        });
        await recordMarketplacePaymentAdminAlertInTx(tx, { checkoutId: checkout.id, paymentReference: payment.publicReference, isQaAcceptance: checkout.isQaAcceptance, state: "PAID" });
        return Object.freeze({ id: payment.id, publicReference: payment.publicReference, amount: payment.amount.toFixed(2), currency: "ZAR" as const, replayed: false, walletSettled: true });
      }

      if (breakdown.mode === "SPLIT_PAYSTACK") {
        const reserve = await reserveWalletSpendWithinTransaction(tx, {
          owner,
          amount: breakdown.walletAmount,
          operationId: command.operationId,
          subject: {
            subjectType: "MARKETPLACE_CHECKOUT",
            subjectId: command.checkoutId,
            subjectReference: command.checkoutReference,
          },
          actorUserId: subject.customerUserId,
        });

        const payment = await tx.payment.create({
          data: {
            publicReference,
            subjectType: "MARKETPLACE_CHECKOUT",
            marketplaceCheckoutId: command.checkoutId,
            orderId: null,
            userId: subject.customerUserId,
            provider: null,
            purpose: "ORDER",
            status: "CREATED",
            amount: new Prisma.Decimal(breakdown.remainingProviderAmount),
            currency: "ZAR",
            creationIdempotencyKey: command.operationId,
            creationRequestHash: requestHash,
            version: 0,
            latestAttemptNumber: 0,
            isQaAcceptance: Boolean(checkout.isQaAcceptance),
            qaAcceptanceRunId: checkout.qaAcceptanceRunId ?? null,
            metadata: {
              subjectType: "MARKETPLACE_CHECKOUT",
              checkoutReference: command.checkoutReference,
              commercialFingerprint: command.commercialFingerprint,
              policyVersion: PAYMENT_POLICY_VERSION,
              walletSplit: true,
              walletAmount: breakdown.walletAmount,
              walletReserveJournalId: reserve.journalId,
              walletReserveOperationId: command.operationId,
              digitalRequired: command.amount,
              walletOwnerType: "CUSTOMER",
              walletOwnerId: subject.customerUserId,
            },
          },
        });

        await tx.marketplaceInventoryReservation.update({ where: { id: reservation.id }, data: { status: "PAYMENT_PENDING_HOLD", paymentId: payment.id } });
        await tx.marketplaceCheckout.update({ where: { id: checkout.id }, data: { status: "PAYMENT_PENDING" } });
        await tx.paymentStatusHistory.create({
          data: {
            paymentId: payment.id,
            fromStatus: null,
            toStatus: "CREATED",
            reasonCode: "MARKETPLACE_PAYMENT_PREPARED_SPLIT_WALLET",
            actorType: "PAYER",
            actorId: subject.customerUserId,
            metadata: { checkoutReference: command.checkoutReference, commercialFingerprint: command.commercialFingerprint },
          },
        });
        await recordMarketplacePaymentAdminAlertInTx(tx, { checkoutId: checkout.id, paymentReference: payment.publicReference, isQaAcceptance: checkout.isQaAcceptance, state: "PENDING" });
        return Object.freeze({ id: payment.id, publicReference: payment.publicReference, amount: payment.amount.toFixed(2), currency: "ZAR" as const, replayed: false, walletSettled: false });
      }
    }

    if (new Prisma.Decimal(command.amount).lt("1.00")) throw new PaymentError("PAYMENT_INVALID_AMOUNT", "Paystack requires at least R1.00. Pay the entire online amount with wallet or revise the checkout.");
    const payment = await tx.payment.create({ data: {
      publicReference: newPublicPaymentReference(), subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: command.checkoutId,
      orderId: null, userId: subject.customerUserId ?? null, provider: null, purpose: "ORDER", status: "CREATED",
      amount: new Prisma.Decimal(command.amount), currency: "ZAR", creationIdempotencyKey: command.operationId,
      creationRequestHash: requestHash, version: 0, latestAttemptNumber: 0,
      isQaAcceptance: Boolean(checkout.isQaAcceptance),
      qaAcceptanceRunId: checkout.qaAcceptanceRunId ?? null,
      metadata: { subjectType: "MARKETPLACE_CHECKOUT", checkoutReference: command.checkoutReference, commercialFingerprint: command.commercialFingerprint, policyVersion: PAYMENT_POLICY_VERSION },
    } });
    await tx.marketplaceInventoryReservation.update({ where: { id: reservation.id }, data: { status: "PAYMENT_PENDING_HOLD", paymentId: payment.id } });
    await tx.marketplaceCheckout.update({ where: { id: checkout.id }, data: { status: "PAYMENT_PENDING" } });
    await tx.paymentStatusHistory.create({ data: { paymentId: payment.id, fromStatus: null, toStatus: "CREATED", reasonCode: "MARKETPLACE_PAYMENT_PREPARED", actorType: subject.customerUserId ? "PAYER" : "SYSTEM", actorId: subject.customerUserId ?? null, metadata: { checkoutReference: command.checkoutReference, commercialFingerprint: command.commercialFingerprint } } });
    await recordMarketplacePaymentAdminAlertInTx(tx, { checkoutId: checkout.id, paymentReference: payment.publicReference, isQaAcceptance: checkout.isQaAcceptance, state: "PENDING" });
    return Object.freeze({ id: payment.id, publicReference: payment.publicReference, amount: payment.amount.toFixed(2), currency: "ZAR" as const, replayed: false, walletSettled: false });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
