import { Phase6MarketplaceDeliveryQuoteAdapter } from "@/lib/marketplace-checkout/marketplace-delivery-quote.service";
import { createPhase6MarketplaceQuoteAuthority } from "@/lib/marketplace-checkout/phase6-marketplace-quote-authority";
import { assertMarketplaceCheckoutProductionReady } from "@/lib/marketplace-checkout/production-lock";
import { createPrismaMarketplaceAcknowledgementRepository, createPrismaMarketplaceReviewRepository } from "@/lib/marketplace-checkout/prisma-review-composition.repository";
import { acknowledgeMarketplaceCheckoutReviewPersisted, reviewMarketplaceCheckout } from "@/lib/marketplace-checkout/checkout-review-persistence.service";
import { resolveMarketplaceCartLine, type CartOwner } from "@/lib/marketplace-checkout/cart.service";
import type { PromotionEvaluationAdapter, ReviewLine, RevalidatedLine, WelcomeEligibilityAdapter } from "@/lib/marketplace-checkout/checkout-review.service";
import { createPrismaCustomerDeliveryEntitlementRepository, SubscriptionAwareMarketplaceDeliveryQuoteAdapter } from "@/lib/subscriptions/subscription-delivery-benefit.service";
import { resolvePromotionProductionComposition } from "@/lib/promotions/promotion-composition-root";
import { MarketplaceCheckoutError } from "./errors";
import { resolveMarketplaceOperationApproval } from "@/lib/marketplace-checkout/controlled-acceptance-bridge";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { reservePromotions } from "@/lib/promotions/checkout-promotions.service";
import { attachPromotionStoreReferences } from "@/lib/promotions/promotion-allocation-policy";

class Phase23PromotionEvaluationAdapter implements PromotionEvaluationAdapter {
  async evaluate(input: Parameters<PromotionEvaluationAdapter["evaluate"]>[0]) {
    try {
      const result = await resolvePromotionProductionComposition("EVALUATION").evaluate(input);
      return {
        totalDiscount: result.totalDiscount,
        totalPlatformFunding: result.totalPlatformFunding,
        totalStoreFunding: result.totalStoreFunding,
        allocations: attachPromotionStoreReferences(result.allocations, input.storeGroups),
        evidence: {
          applied: result.applied,
          stackingEvidence: result.stackingEvidence,
        },
      };
    } catch (error) {
      if (error instanceof Error && error.name === "PromotionsProductionLockedError") return null;
      throw error;
    }
  }
}

/**
 * The production root deliberately resolves every real authority before the
 * Phase 20 lock is checked. This makes the lock a readiness gate, never a
 * substitute for an unimplemented adapter.
 */
export function resolveMarketplaceCheckoutProductionComposition() {
  return Object.freeze({
    deliveryQuotes: new Phase6MarketplaceDeliveryQuoteAdapter(createPhase6MarketplaceQuoteAuthority()),
    phase6Authority: "matrix-quote.service.createMarketplaceMatrixQuote" as const,
    phase10Authority: "payment-preparation.service.prepareMarketplacePayment" as const,
    paymentCheckoutAuthority: "marketplace-paystack-checkout.service.prepareMarketplacePaystackCustomerAction" as const,
    phase12Authority: "marketplace-payment-success-hook.service.onVerifiedMarketplacePaymentSucceeded" as const,
    finalizationAuthority: "prisma-marketplace-finalization.repository.createPrismaMarketplaceFinalizationRepository" as const,
    settlementAuthority: "settlement.service.settleMarketplaceStoreOrder" as const,
  });
}

export function resolveAndAssertMarketplaceCheckoutOperation(
  operation: Parameters<typeof assertMarketplaceCheckoutProductionReady>[0],
  testApproval?: Parameters<typeof assertMarketplaceCheckoutProductionReady>[1],
) {
  const composition = resolveMarketplaceCheckoutProductionComposition();
  assertMarketplaceCheckoutProductionReady(operation, testApproval);
  return composition;
}

function revalidatedLine(line: ReviewLine, allowQaInternal = false): Promise<RevalidatedLine> {
  return resolveMarketplaceCartLine({
    offerReference: line.offerReference,
    variantReference: line.variantReference,
    quantity: line.quantity,
    modifiers: (line.modifiers ?? []).map((modifier) => ({ groupReference: modifier.groupReference, optionReference: modifier.optionReference, quantity: modifier.quantity })),
  }, undefined, allowQaInternal ? { allowQaInternal: true } : undefined).then((resolved) => {
    const modifierUnitTotal = resolved.modifiers.reduce((total, modifier) => total.add(new Prisma.Decimal(modifier.priceDelta).mul(modifier.quantity)), new Prisma.Decimal(0));
    const base = new Prisma.Decimal(resolved.unitPrice);
    return Object.freeze({
      lineReference: line.lineReference,
      productTitle: resolved.productTitle,
      variantTitle: resolved.variantTitle,
      modifiers: resolved.modifierSnapshots,
      available: true,
      quantity: resolved.quantity,
      priceVersion: resolved.priceVersion,
      publicationVersion: resolved.publicationVersion,
      baseUnitPrice: resolved.unitPrice,
      modifierUnitTotal: modifierUnitTotal.toFixed(2),
      lineTotal: base.add(modifierUnitTotal).mul(resolved.quantity).toFixed(2),
      modifierValid: true,
    });
  });
}

export async function executeMarketplaceCheckoutReview(input: Readonly<{
  reference: string; owner: CartOwner; operationId: string; requestHash: string; expectedVersion: number;
  welcomeEligibilityAdapter?: WelcomeEligibilityAdapter;
  paymentPreference?: import("./payment-plan").MarketplaceBuyerPaymentPreference;
}>) {
  const effectiveApproval = await resolveMarketplaceOperationApproval({
    reference: input.reference,
    owner: input.owner,
  });
  const composition = resolveAndAssertMarketplaceCheckoutOperation("CHECKOUT_REVIEW", effectiveApproval);
  const qaApproval = effectiveApproval?.qaAcceptanceApproved ? effectiveApproval : null;
  const quoteAdapter = input.owner.type === "CUSTOMER"
    ? new SubscriptionAwareMarketplaceDeliveryQuoteAdapter(composition.deliveryQuotes, createPrismaCustomerDeliveryEntitlementRepository(), input.owner.userId, input.operationId)
    : composition.deliveryQuotes;
  const result = await reviewMarketplaceCheckout(createPrismaMarketplaceReviewRepository(), {
    ...input,
    commissionPolicyVersion: "phase14-frozen-policy-v1",
    quoteAdapter,
    promotionAdapter: new Phase23PromotionEvaluationAdapter(),
    welcomeEligibilityAdapter: input.welcomeEligibilityAdapter,
    resolveLine: (line) => revalidatedLine(line, Boolean(qaApproval?.qaAcceptanceApproved)),
  });
  const promotionEvidence = result.promotionEvidence;
  if (result.status === "READY_FOR_REVIEW" && promotionEvidence && typeof promotionEvidence === "object" && "evidence" in promotionEvidence) {
    const evidence = promotionEvidence.evidence;
    if (evidence && typeof evidence === "object" && "applied" in evidence && Array.isArray(evidence.applied) && evidence.applied.length) {
      const operationId = `promotion-review:${createHash("sha256").update(`${input.reference}:${result.reviewVersion}`).digest("hex").slice(0, 40)}`;
      await reservePromotions({ owner: input.owner, checkoutReference: input.reference, operationId });
    }
  }
  return result;
}

export async function executeMarketplaceCheckoutAcknowledgement(input: Readonly<{
  reference: string; owner: CartOwner; operationId: string; requestHash: string; expectedVersion: number;
  reviewVersion: number; commercialFingerprint: string; acknowledgedTotalReference: string; termsVersion: string; privacyVersion: string; refundPolicyReferences: readonly string[];
}>) {
  const effectiveApproval = await resolveMarketplaceOperationApproval({
    reference: input.reference,
    owner: input.owner,
  });
  resolveAndAssertMarketplaceCheckoutOperation("ACKNOWLEDGEMENT", effectiveApproval);
  return acknowledgeMarketplaceCheckoutReviewPersisted(createPrismaMarketplaceAcknowledgementRepository(), input);
}

export async function executeMarketplaceDeliveryQuotes(input: Readonly<{
  reference: string; owner: CartOwner; expectedVersion: number; courierServiceKey?: string;
}>) {
  const effectiveApproval = await resolveMarketplaceOperationApproval({
    reference: input.reference,
    owner: input.owner,
  });
  const composition = resolveAndAssertMarketplaceCheckoutOperation("DELIVERY_QUOTE", effectiveApproval);
  const repository = createPrismaMarketplaceReviewRepository();
  return repository.transaction(async () => {
    const checkout = await repository.lockCheckout(input.reference, input.owner);
    if (!checkout) throw new MarketplaceCheckoutError("CHECKOUT_ACCESS_DENIED", "Checkout is unavailable.");
    if (checkout.version !== input.expectedVersion) throw new MarketplaceCheckoutError("CHECKOUT_VERSION_CONFLICT", "Checkout changed. Refresh and try again.");
    const serviceArea = checkout.addressServiceAreaReference;
    if (!serviceArea) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Confirm the delivery address before calculating delivery.");
    return Promise.all(checkout.groups.map(async (group) => ({ storeReference: group.storeReference, ...await composition.deliveryQuotes.quoteStoreGroup({
      checkoutReference: checkout.publicReference,
      storeReference: group.storeReference,
      pickupLocationReference: group.pickupLocationReference ?? `loc_${group.storeReference}`,
      serviceAreaReference: serviceArea,
      fulfilmentMode: group.fulfilmentMode,
      lineCount: group.lines.length,
      courierServiceKey: input.courierServiceKey,
    }) })));
  });
}
