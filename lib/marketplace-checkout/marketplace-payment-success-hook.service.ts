/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 20 delegates remain dynamic until Prisma generation is permitted. */
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { finalizePaidMarketplaceCheckout, type MarketplaceFinalizationRepository } from "@/lib/marketplace-checkout/marketplace-checkout-finalization.service";
import { assertPaymentSubjectIntegrity } from "@/lib/payments/payment-subject-policy";
import { prisma } from "@/lib/db/prisma";
import { createPrismaMarketplaceFinalizationRepository } from "@/lib/marketplace-checkout/prisma-marketplace-finalization.repository";
import { assertMarketplaceCheckoutProductionReady } from "@/lib/marketplace-checkout/production-lock";
import type { CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";

export type MarketplacePaymentSuccessHookRepository = Readonly<{
  getPaymentSubject(paymentId: string): Promise<{
    id: string; subjectType: "COURIER_ORDER" | "MARKETPLACE_CHECKOUT"; userId: string | null; orderId: string | null;
    marketplaceCheckoutId: string | null; marketplaceOrderId: string | null; checkoutCustomerUserId: string | null; checkoutGuestAccessTokenHash: string | null;
  } | null>;
  createOrResolveFinalizationReceipt(input: Readonly<{ paymentId: string; checkoutId: string; operationId: string }>): Promise<{ operationId: string }>;
  markCheckoutReconciliationRequired(input: Readonly<{ checkoutId: string; paymentId: string; operationId: string; safeReason: string }>): Promise<void>;
}>;

/**
 * Called only after the Phase 12 payment-success transaction has committed.
 * A marketplace failure is isolated into reconciliation and never rolls back
 * the verified provider receipt or the held customer funds.
 */

export async function onVerifiedMarketplacePaymentSucceeded(
  repository: MarketplacePaymentSuccessHookRepository,
  finalizationRepository: MarketplaceFinalizationRepository,
  paymentId: string,
  testApproval?: {
    approved?: true;
    qaAcceptanceApproved?: true;
    controlledAcceptanceApproved?: true;
    existingPaidLiabilityApproved?: true;
    releaseAuthorization?: CommercialReleaseAuthorizationSnapshot | null;
  },
): Promise<void> {
  const payment = await repository.getPaymentSubject(paymentId);
  if (!payment || payment.subjectType !== "MARKETPLACE_CHECKOUT") return;
  assertPaymentSubjectIntegrity(payment);
  const receipt = await repository.createOrResolveFinalizationReceipt({ paymentId: payment.id, checkoutId: payment.marketplaceCheckoutId!, operationId: `marketplace-finalization:${payment.id}` });
  try {
    let effectiveApproval = testApproval;
    if (
      !effectiveApproval?.approved &&
      !effectiveApproval?.qaAcceptanceApproved &&
      !effectiveApproval?.controlledAcceptanceApproved &&
      !effectiveApproval?.existingPaidLiabilityApproved
    ) {
      const paymentMeta = typeof prisma.payment?.findUnique === "function"
        ? await prisma.payment.findUnique({ where: { id: payment.id }, select: { isQaAcceptance: true, status: true } }).catch(() => null)
        : null;
      if (paymentMeta?.isQaAcceptance) {
        effectiveApproval = { qaAcceptanceApproved: true };
      } else if (paymentMeta?.status === "SUCCEEDED") {
        // Already-captured customer funds must finalize even if new public commerce was paused.
        effectiveApproval = { existingPaidLiabilityApproved: true };
      }
    }
    // The provider receipt and durable finalization intent are safe evidence;
    // only canonical finalization remains behind the source production gate.
    assertMarketplaceCheckoutProductionReady("ORDER_FINALIZATION", effectiveApproval);
    await finalizePaidMarketplaceCheckout(finalizationRepository, { paymentId: payment.id, checkoutId: payment.marketplaceCheckoutId!, operationId: receipt.operationId, guestConfirmationHash: payment.checkoutCustomerUserId ? null : payment.checkoutGuestAccessTokenHash, testApproval: effectiveApproval });
  } catch (error) {
    await repository.markCheckoutReconciliationRequired({ checkoutId: payment.marketplaceCheckoutId!, paymentId: payment.id, operationId: receipt.operationId, safeReason: error instanceof MarketplaceCheckoutError ? error.code : "FINALIZATION_APPLICATION_FAILURE" });
    // Keep the verified capture committed, but let the durable dispatcher
    // record failure instead of claiming a paid order was finalized.
    throw error;
  }
}

export function createPrismaMarketplacePaymentSuccessHookRepository(database: any = prisma): MarketplacePaymentSuccessHookRepository {
  return Object.freeze({
    async getPaymentSubject(paymentId) {
      const payment = await database.payment.findUnique({ where: { id: paymentId }, include: { marketplaceCheckout: true } });
      if (!payment) return null;
      return { id: payment.id, subjectType: payment.subjectType, userId: payment.userId, orderId: payment.orderId, marketplaceCheckoutId: payment.marketplaceCheckoutId, marketplaceOrderId: payment.marketplaceOrderId, checkoutCustomerUserId: payment.marketplaceCheckout?.customerUserId ?? null, checkoutGuestAccessTokenHash: payment.marketplaceCheckout?.guestAccessTokenHash ?? null };
    },
    async createOrResolveFinalizationReceipt(input) {
      return database.$transaction(async (tx: any) => {
        await tx.$queryRaw`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${input.checkoutId} FOR UPDATE`;
        const existing = await tx.marketplaceCheckoutOperation.findUnique({ where: { checkoutId_operationId: { checkoutId: input.checkoutId, operationId: input.operationId } } });
        if (existing) {
          if (existing.type !== "FINALIZE" || existing.requestHash !== `payment:${input.paymentId}`) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Finalization operation identity conflicts.");
          return { operationId: existing.operationId };
        }
        await tx.marketplaceCheckoutOperation.create({ data: { checkoutId: input.checkoutId, operationId: input.operationId, requestHash: `payment:${input.paymentId}`, type: "FINALIZE", response: { paymentId: input.paymentId } } });
        return { operationId: input.operationId };
      }, { isolationLevel: "ReadCommitted" });
    },
    async markCheckoutReconciliationRequired(input) {
      await database.$transaction(async (tx: any) => {
        await tx.$queryRaw`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${input.checkoutId} FOR UPDATE`;
        const completed = await tx.marketplaceOrder.findUnique({ where: { checkoutId: input.checkoutId }, select: { paymentId: true } });
        if (completed?.paymentId === input.paymentId) return;
        await tx.marketplaceCheckout.update({ where: { id: input.checkoutId }, data: { status: "RECONCILIATION_REQUIRED" } });
        await tx.marketplaceCheckoutReconciliationCase.upsert({ where: { checkoutId_reason_operationId: { checkoutId: input.checkoutId, reason: "ORDER_CREATION_FAILURE", operationId: input.operationId } }, create: { publicReference: `mrec_${input.operationId}`, checkoutId: input.checkoutId, paymentId: input.paymentId, reason: "ORDER_CREATION_FAILURE", priority: "CRITICAL", safeSummary: input.safeReason, operationId: input.operationId }, update: { observationCount: { increment: 1 }, safeSummary: input.safeReason } });
        await recordAdminAlertIntentInTx(tx, {
          eventType: "STORE_READINESS_BLOCKER",
          aggregateReference: `checkout:${input.checkoutId}`,
          title: `Marketplace order finalization blocked (${input.safeReason})`,
          summary: `Paid checkout ${input.checkoutId} entered reconciliation (${input.safeReason}).`,
          adminPath: "/admin/stores",
          metadata: { checkoutId: input.checkoutId, paymentId: input.paymentId, safeReason: input.safeReason },
        });
      });
    },
  });
}

export async function onVerifiedMarketplacePaymentSucceededInProduction(paymentId: string): Promise<void> {
  // The explicit Phase 20 gate is intentionally evaluated by the finalizer.
  await onVerifiedMarketplacePaymentSucceeded(createPrismaMarketplacePaymentSuccessHookRepository(), createPrismaMarketplaceFinalizationRepository(), paymentId);
}
