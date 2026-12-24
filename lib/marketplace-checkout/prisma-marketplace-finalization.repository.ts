/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 20 Prisma client generation is deferred by instruction. */
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { withPaymentDatabaseRetry } from "@/lib/payments/retry";
import { assertMarketplaceDigitalFunding, marketplaceDigitalReceiptInclude } from "./payment-funding";
import { assertMarketplacePaymentPlanTotals } from "./payment-plan";
import { prisma } from "@/lib/db/prisma";
import { createTransactionContext } from "@/lib/db/transaction-context";
import { assertFrozenReservationCoverage } from "./review-inventory";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { postPlatformSubsidyJournalInTx } from "@/lib/promotions/platform-subsidy-ledger.service";
import { commitMarketplacePromotionRedemptions } from "@/lib/promotions/promotion-redemption.service";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import type { PromotionEvaluationResult } from "@/lib/promotions/promotion-evaluation.service";
import type { MarketplaceFinalizationRepository, MarketplacePaidLine, MarketplacePaidStoreGroup, PaidMarketplaceCheckout } from "@/lib/marketplace-checkout/marketplace-checkout-finalization.service";

const reference = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const money = (value: any) => typeof value === "string" ? value : value?.toFixed?.(2) ?? "0.00";

function cents(value: string): bigint { const match = /^(\d+)\.(\d{2})$/.exec(value); if (!match) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "Frozen financial evidence is not exact ZAR."); return BigInt(match[1]) * BigInt(100) + BigInt(match[2]); }
function zar(value: bigint): string { return `${value / BigInt(100)}.${(value % BigInt(100)).toString().padStart(2, "0")}`; }
function total(values: readonly string[]): string { return zar(values.reduce((sum, value) => sum + cents(value), BigInt(0))); }
function same(left: string, right: string): boolean { return cents(left) === cents(right); }
function scaled(value: string, quantity: number): string { return zar(cents(value) * BigInt(quantity)); }

function settlement(group: any, evidence: any, commercialFingerprint: string): MarketplacePaidStoreGroup["settlement"] {
  if (!evidence || evidence.checkoutStoreGroupId !== group.id || evidence.commercialFingerprint !== commercialFingerprint || evidence.reviewVersion < 1 || !evidence.sourceEvidenceFingerprint || !evidence.sellerIdentityEvidence || !evidence.commissionEvidence) {
    throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "Frozen settlement evidence is required before a paid marketplace checkout can finalize.");
  }
  const sellerBasis = money(evidence.sellerSettlementBasisAmount); const commissionAmount = money(evidence.attributedCommissionAmount); const storeEarningAmount = money(evidence.netStoreEarningAmount); const deliveryFeeResidual = money(group.deliveryFee);
  if (cents(sellerBasis) <= BigInt(0) || cents(commissionAmount) < BigInt(0) || cents(storeEarningAmount) < BigInt(0) || cents(sellerBasis) - cents(commissionAmount) !== cents(storeEarningAmount) || !same(money(evidence.deliveryFeeExcludedAmount), deliveryFeeResidual)) {
    throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "Frozen seller settlement evidence does not reconcile with the accepted checkout.");
  }
  return { commissionPlanReference: evidence.commissionPlanReference, commissionPlanVersion: String(evidence.commissionPlanVersion), sellerBasis, commissionAmount, storeEarningAmount, deliveryFeeResidual, sourceEvidenceFingerprint: evidence.sourceEvidenceFingerprint, sourceSettlementEvidenceId: evidence.id, sourceCheckoutId: evidence.checkoutId, sourceCheckoutReviewVersion: evidence.reviewVersion, sourceCheckoutStoreGroupId: evidence.checkoutStoreGroupId, sourceCommercialFingerprint: evidence.commercialFingerprint };
}

function line(row: any, allocation: any): MarketplacePaidLine {
  const sellerBasis = money(allocation.sellerSettlementBasisAmount); const commission = money(allocation.attributedCommissionAmount); const earning = money(allocation.netStoreEarningAmount);
  const storeFundedDiscount = allocation.storeFundedDiscountAmount == null ? "0.00" : money(allocation.storeFundedDiscountAmount);
  if (allocation.checkoutLineSnapshotId !== row.id || !same(scaled(money(row.baseUnitPrice), row.quantity), money(allocation.merchandiseBasisAmount)) || !same(scaled(money(row.modifierUnitTotal), row.quantity), money(allocation.modifierBasisAmount)) || cents(money(allocation.merchandiseBasisAmount)) + cents(money(allocation.modifierBasisAmount)) - cents(storeFundedDiscount) !== cents(sellerBasis) || cents(sellerBasis) - cents(commission) !== cents(earning)) {
    throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "Frozen line allocation does not match the accepted checkout line.");
  }
  return {
    checkoutLineSnapshotId: row.id, productReference: row.productReference, variantReference: row.variantReference, offerReference: row.offerReference,
    title: row.productTitle, variantTitle: row.variantTitle, quantity: row.quantity, baseUnitPrice: money(row.baseUnitPrice), modifierUnitTotal: money(row.modifierUnitTotal), effectiveUnitPrice: money(row.effectiveUnitPrice), lineTotal: money(row.lineTotal), taxTreatment: row.taxTreatment, includedTaxAmount: row.includedTaxAmount ? money(row.includedTaxAmount) : null,
    modifiers: row.modifiers.map((item: any) => ({ groupReference: item.groupReference, groupName: item.groupName, optionReference: item.optionReference, optionName: item.optionName, quantity: item.quantity, priceDelta: money(item.priceDelta), totalContribution: money(item.totalContribution), sourceVersion: item.sourceVersion })),
    allocations: [{ type: "SELLER_BASIS", amount: sellerBasis, allocationVersion: allocation.allocationVersion, roundingSequence: allocation.roundingSequence * 3, finalCentRecipient: false }, { type: "COMMISSION", amount: commission, allocationVersion: allocation.allocationVersion, roundingSequence: allocation.roundingSequence * 3 + 1, finalCentRecipient: false }, { type: "STORE_EARNING", amount: earning, allocationVersion: allocation.allocationVersion, roundingSequence: allocation.roundingSequence * 3 + 2, finalCentRecipient: allocation.finalCentRecipient }],
  };
}

export function buildPaidMarketplaceCheckoutFromFrozenEvidence(row: any, evidence: readonly any[], acknowledgement: any): PaidMarketplaceCheckout {
  assertMarketplacePaymentPlanTotals({ grandTotal: money(row.grandTotal), digitalRequired: row.digitalRequired == null ? null : money(row.digitalRequired), cashRequired: money(row.cashRequired), groups: row.storeGroups.map((g: any) => ({ ...g, groupTotal: money(g.groupTotal) })) });
  const commercialFingerprint = row.acceptedFingerprint ?? row.commercialFingerprint ?? "";
  const expectedVersions = evidence.map((item: any) => `${item.publicReference}:${item.evidenceVersion}:${item.sourceEvidenceFingerprint}`).sort();
  const acknowledgedVersions = Array.isArray(acknowledgement?.settlementEvidenceVersions) ? [...acknowledgement.settlementEvidenceVersions].sort() : [];
  if (!commercialFingerprint || acknowledgement?.commercialFingerprint !== commercialFingerprint || JSON.stringify(expectedVersions) !== JSON.stringify(acknowledgedVersions)) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "The accepted checkout does not bind the complete frozen seller settlement evidence.");
  return {
    id: row.id, publicReference: row.publicReference, cartId: row.cartId, status: row.status, currency: row.currency, promotionDiscount: row.promotionDiscount ? money(row.promotionDiscount) : "0.00", grandTotal: money(row.grandTotal), digitalRequired: money(row.digitalRequired ?? row.grandTotal), cashRequired: money(row.cashRequired), commercialFingerprint, customerUserId: row.customerUserId,
    storeGroups: row.storeGroups.map((group: any) => {
      const frozenEvidence = evidence.find((item: any) => item.checkoutStoreGroupId === group.id);
      const frozen = settlement(group, frozenEvidence, commercialFingerprint);
      const allocations = new Map((frozenEvidence?.allocations ?? []).map((item: any) => [item.checkoutLineSnapshotId, item]));
      if (allocations.size !== group.lines.length) throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "Every accepted order line requires frozen settlement allocation evidence.");
      const lines = group.lines.map((item: any) => { const allocation = allocations.get(item.id); if (!allocation) throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "A frozen settlement allocation is missing for an accepted order line."); return line(item, allocation); });
      if (!same(total(lines.map((item: any) => item.allocations[0].amount)), frozen.sellerBasis) || !same(total(lines.map((item: any) => item.allocations[1].amount)), frozen.commissionAmount) || !same(total(lines.map((item: any) => item.allocations[2].amount)), frozen.storeEarningAmount) || !same(total([money(group.merchandiseSubtotal), money(group.modifierSubtotal), money(group.deliveryFee)]), money(group.groupTotal))) throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "Frozen store settlement totals do not reconcile with the accepted checkout.");
      const seller = frozenEvidence.sellerIdentityEvidence as Record<string, unknown>; const policies = frozenEvidence.policyReferences as Record<string, unknown>;
      if (typeof seller.storePublicReference !== "string" || typeof seller.legalName !== "string") throw new MarketplaceCheckoutError("SELLER_IDENTITY_INCOMPLETE", "Frozen seller identity evidence is incomplete.");
      return { checkoutStoreGroupId: group.id, paymentPlan: group.paymentPlan, fulfilmentMode: group.fulfilmentMode, storeId: group.storeId, storeReference: seller.storePublicReference, merchandiseSubtotal: money(group.merchandiseSubtotal), modifierSubtotal: money(group.modifierSubtotal), deliveryFee: money(group.deliveryFee), groupTotal: money(group.groupTotal), sellerIdentityEvidence: seller, taxEvidence: frozenEvidence.taxEvidence, termsReference: typeof policies.termsReference === "string" ? policies.termsReference : null, refundPolicyReference: null, lines, settlement: frozen };
    }),
  };
}

/** Real Serializable Prisma adapter used only through the Phase 20 finalizer. */
export function createPrismaMarketplaceFinalizationRepository(database: any = prisma): MarketplaceFinalizationRepository {
  const { db, run } = createTransactionContext(database);
  return Object.freeze({
    transaction: async <T>(work: () => Promise<T>): Promise<T> => withPaymentDatabaseRetry<T>(() => database.$transaction((tx: any) => run(tx, work), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000, maxWait: 10000 })),
    lockVerifiedSuccessfulPayment: async (paymentId: string) => {
      await db.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} FOR UPDATE`);
      const payment = await db.payment.findUnique({ where: { id: paymentId }, include: marketplaceDigitalReceiptInclude });
      const funded = payment?.status === "SUCCEEDED" ? await assertMarketplaceDigitalFunding(db, payment) : payment?.amount;
      return payment ? { id: payment.id, publicReference: payment.publicReference, status: payment.status, amount: money(funded), currency: payment.currency, marketplaceCheckoutId: payment.marketplaceCheckoutId } : null;
    },
    lockCheckout: async (checkoutId: string) => {
      await db.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${checkoutId} FOR UPDATE`);
      const row = await db.marketplaceCheckout.findUnique({ where: { id: checkoutId }, include: { storeGroups: { include: { lines: { include: { modifiers: true } } } } } });
      if (!row) return null;
      const currentLines = await db.marketplaceCheckoutLineSnapshot.findMany({ where: { checkoutId, reviewVersion: row.reviewVersion }, include: { modifiers: true } });
      for (const group of row.storeGroups) group.lines = currentLines.filter((item: any) => item.storeGroupId === group.id);
      const evidence = await db.marketplaceCheckoutStoreSettlementEvidence.findMany({ where: { checkoutId, reviewVersion: row.reviewVersion }, include: { allocations: true }, orderBy: { checkoutStoreGroupId: "asc" } });
      const acknowledgement = await db.marketplaceCheckoutAcknowledgement.findUnique({ where: { checkoutId_reviewVersion: { checkoutId, reviewVersion: row.reviewVersion } } });
      if (evidence.length !== row.storeGroups.length) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "Every accepted store group requires frozen settlement evidence.");
      return buildPaidMarketplaceCheckoutFromFrozenEvidence(row, evidence, acknowledgement);
    },
    mayRecoverFinalization: async ({ checkoutId, paymentId, operationId }) => {
      const cases = await db.marketplaceCheckoutReconciliationCase.findMany({ where: { checkoutId, status: { in: ["OPEN", "MONITORING"] } }, select: { reason: true, paymentId: true, operationId: true } });
      return cases.length > 0 && cases.every((item: any) => item.reason === "ORDER_CREATION_FAILURE" && item.paymentId === paymentId && item.operationId === operationId);
    },
    resolveFinalizationRecovery: async ({ checkoutId, paymentId, operationId }) => {
      await db.marketplaceCheckoutReconciliationCase.updateMany({ where: { checkoutId, paymentId, operationId, reason: "ORDER_CREATION_FAILURE", status: { in: ["OPEN", "MONITORING"] } }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionCode: "FINALIZATION_RETRIED" } });
    },
    lockReservation: async (checkoutId: string) => {
      const row = await db.marketplaceInventoryReservation.findFirst({ where: { checkoutId, status: { in: ["ACTIVE", "PAYMENT_PENDING_HOLD"] } }, include: { items: true }, orderBy: { createdAt: "asc" } });
      if (row) await db.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceInventoryReservation" WHERE "id" = ${row.id} FOR UPDATE`);
      return row ? { id: row.id, status: row.status, commercialFingerprint: row.commercialFingerprint } : null;
    },
    findOrderByCheckout: async (checkoutId: string) => db.marketplaceOrder.findUnique({ where: { checkoutId }, select: { publicReference: true } }),
    consumeReservation: async (reservationId: string, paymentId: string, operationId: string) => {
      const reservation = await db.marketplaceInventoryReservation.findUnique({ where: { id: reservationId }, include: { items: { include: { inventoryLevel: true } } } });
      if (!reservation) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Reservation disappeared before finalization.");
      const ordered = [...reservation.items].sort((a: any, b: any) => a.inventoryLevelId.localeCompare(b.inventoryLevelId));
      const checkout = await db.marketplaceCheckout.findUniqueOrThrow({
        where: { id: reservation.checkoutId }, select: { reviewVersion: true },
      });
      const sources = await db.marketplaceCheckoutLineSnapshot.findMany({
        where: { checkoutId: reservation.checkoutId, reviewVersion: checkout.reviewVersion },
        select: { inventoryTrackingMode: true, inventoryItemId: true, inventoryLocationId: true, quantity: true },
      });
      assertFrozenReservationCoverage(sources, ordered);
      if (ordered.length) await db.$queryRaw(Prisma.sql`SELECT "id" FROM "CatalogInventoryLevel" WHERE "id" IN (${Prisma.join(ordered.map((item: any) => item.inventoryLevelId))}) ORDER BY "id" ASC FOR UPDATE`);
      for (const item of ordered) {
        const level = await db.catalogInventoryLevel.findUnique({ where: { id: item.inventoryLevelId }, include: { inventoryItem: { include: { offer: { include: { store: true } } } }, location: true } });
        if (!level || level.reserved < item.quantity || level.onHand < item.quantity || level.available < 0) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Reserved inventory no longer has a valid locked projection.");
        const actorUserId = level.inventoryItem.offer.store.ownerUserId;
        if (!actorUserId) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "The locked inventory item is missing canonical store ownership evidence.");
        await db.catalogInventoryLevel.update({ where: { id: level.id }, data: { onHand: { decrement: item.quantity }, reserved: { decrement: item.quantity }, version: { increment: 1 } } });
        await db.catalogInventoryMovement.create({ data: { publicReference: reference("CIM"), inventoryItemId: level.inventoryItemId, locationId: level.locationId, type: "SALE_COMMITMENT", quantityDelta: -item.quantity, operationId: `${operationId}:${level.id}`, requestHash: operationId, reasonCode: "MARKETPLACE_ORDER_COMMITMENT", actorUserId, resultingOnHand: level.onHand - item.quantity } });
      }
      await db.marketplaceInventoryReservation.update({ where: { id: reservationId }, data: { status: "CONSUMED", paymentId, consumedAt: new Date() } });
    },
    createMarketplaceOrder: async ({ checkout: paid, paymentId, paymentReference, guestConfirmationHash }) => {
      void paymentReference;
      const checkoutQa =
        typeof db.marketplaceCheckout?.findUnique === "function"
          ? await db.marketplaceCheckout.findUnique({
              where: { id: paid.id },
              select: { isQaAcceptance: true, qaAcceptanceRunId: true },
            })
          : null;
      const created = await db.marketplaceOrder.create({
        data: {
          publicReference: reference("morder"),
          checkoutId: paid.id,
          paymentId,
          customerUserId: paid.customerUserId,
          guestConfirmationHash,
          currency: "ZAR",
          merchandiseSubtotal: total(paid.storeGroups.map((group) => group.merchandiseSubtotal)),
          modifierSubtotal: total(paid.storeGroups.map((group) => group.modifierSubtotal)),
          deliveryFeeTotal: total(paid.storeGroups.map((group) => group.deliveryFee)),
          promotionDiscount: paid.promotionDiscount ?? "0.00",
          grandTotal: paid.grandTotal,
          digitalRequired: paid.digitalRequired ?? paid.grandTotal,
          cashRequired: paid.cashRequired ?? "0.00",
          commercialFingerprint: paid.commercialFingerprint,
          status: "CONFIRMED",
          isQaAcceptance: Boolean(checkoutQa?.isQaAcceptance),
          qaAcceptanceRunId: checkoutQa?.qaAcceptanceRunId ?? null,
        },
      });
      await db.payment.update({ where: { id: paymentId }, data: { marketplaceOrderId: created.id } });
      const promoDiscount = new Prisma.Decimal(paid.promotionDiscount ?? "0.00");
      if (promoDiscount.greaterThan(0)) {
        try {
          const source = await db.marketplaceCheckout.findUniqueOrThrow({ where: { id: paid.id }, select: { reviewVersion: true, commercialFingerprint: true } });
          const review = await db.marketplaceCheckoutOperation.findFirst({ where: { checkoutId: paid.id, type: "REVIEW" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { response: true } });
          const response = review?.response as any;
          if (!response || response.commercialFingerprint !== paid.commercialFingerprint || source.commercialFingerprint !== paid.commercialFingerprint || !new Prisma.Decimal(response.promotionDiscount ?? -1).equals(promoDiscount)) throw new Error("Promotion review evidence is unavailable.");
          const evidence = response.promotionEvidence;
          if (evidence?.type === "FIRST_STORE_WELCOME") {
            if (!new Prisma.Decimal(evidence.discountAmount ?? -1).equals(promoDiscount)) throw new Error("Welcome promotion evidence does not match the paid order.");
            await postPlatformSubsidyJournalInTx(db, {
              orderId: created.id,
              orderPublicReference: created.publicReference,
              amount: promoDiscount,
              ...(checkoutQa?.isQaAcceptance ? { isQaAcceptance: true } : {}),
            });
            await recordAdminAlertIntentInTx(db, {
              eventType: "COUPON_PROMOTION_REDEEMED",
              aggregateReference: `promo-welcome:${created.id}`,
              adminPath: "/admin/promotions",
              title: `First-store welcome promotion redeemed (${created.publicReference})`,
              summary: `Paid marketplace order ${created.publicReference} redeemed welcome promotion for R${promoDiscount.toFixed(2)}.`,
              metadata: {
                promotionType: "FIRST_STORE_WELCOME",
                marketplaceOrderId: created.id,
                orderPublicReference: created.publicReference,
                discountZar: promoDiscount.toFixed(2),
              },
            });
          } else {
            const applied = evidence?.evidence?.applied;
            if (!Array.isArray(applied) || !applied.length) throw new Error("Promotion review evidence is unavailable.");
            const normalized = applied.map((item: any) => {
              if (!item || typeof item.campaignVersionId !== "string" || typeof item.calculatedDiscount !== "string" || typeof item.platformFunding !== "string" || typeof item.storeFunding !== "string") throw new Error("Promotion review evidence is invalid.");
              return { ...item, calculatedDiscount: new Prisma.Decimal(item.calculatedDiscount), platformFunding: new Prisma.Decimal(item.platformFunding), storeFunding: new Prisma.Decimal(item.storeFunding) };
            });
            if (new Set(normalized.map((item: any) => item.campaignVersionId)).size !== normalized.length || !normalized.reduce((sum: Prisma.Decimal, item: any) => sum.add(item.calculatedDiscount), new Prisma.Decimal(0)).equals(promoDiscount) || normalized.some((item: any) => !item.calculatedDiscount.isFinite() || !item.platformFunding.isFinite() || !item.storeFunding.isFinite() || item.calculatedDiscount.lte(0) || item.platformFunding.lt(0) || item.storeFunding.lt(0) || !item.platformFunding.add(item.storeFunding).equals(item.calculatedDiscount))) throw new Error("Promotion review amounts do not reconcile.");
            const reservations = await db.promotionReservation.findMany({ where: { checkoutId: paid.id, checkoutReviewVersion: source.reviewVersion, campaignVersionId: { in: normalized.map((item: any) => item.campaignVersionId) }, status: "RESERVED" }, select: { id: true } });
            if (reservations.length !== normalized.length) throw new Error("Promotion reservations are unavailable.");
            const operationId = `promotion-commit:${createHash("sha256").update(paid.id).digest("hex").slice(0, 40)}`;
            const requestHash = createHash("sha256").update(`${paid.id}:${paymentId}:${created.id}:${source.reviewVersion}:${paid.commercialFingerprint}`).digest("hex");
            await commitMarketplacePromotionRedemptions({ checkoutId: paid.id, checkoutReviewVersion: source.reviewVersion, acknowledgementFingerprint: paid.commercialFingerprint, paymentId, paymentStatus: "SUCCEEDED", marketplaceOrderId: created.id, reservationIds: reservations.map((item: any) => item.id), frozenEvaluation: { applied: normalized, allocations: [] } as unknown as PromotionEvaluationResult, operationId, requestHash, now: new Date() }, db);
          }
        } catch (error) {
          throw new MarketplaceCheckoutError(
            "CHECKOUT_REVIEW_REQUIRED",
            error instanceof Error ? error.message : "Failed to post canonical platform subsidy journal."
          );
        }
      }
      return { id: created.id, publicReference: created.publicReference };
    },
    createMarketplaceStoreOrder: async ({ marketplaceOrderId, group }) => {
      if (!group.checkoutStoreGroupId) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Finalization is missing the immutable checkout store-group identity.");
      const parentOrder = await db.marketplaceOrder.findUnique({
        where: { id: marketplaceOrderId },
        select: { isQaAcceptance: true, qaAcceptanceRunId: true },
      });
      const created = await db.marketplaceStoreOrder.create({
        data: {
          publicReference: reference("msorder"),
          marketplaceOrderId,
          checkoutStoreGroupId: group.checkoutStoreGroupId,
          storeId: group.storeId,
          status: "PENDING_SETTLEMENT",
          currency: "ZAR",
          merchandiseSubtotal: group.merchandiseSubtotal,
          modifierSubtotal: group.modifierSubtotal,
          deliveryFee: group.deliveryFee,
          groupTotal: group.groupTotal,
          sellerIdentityEvidence: group.sellerIdentityEvidence,
          taxEvidence: group.taxEvidence,
          termsReference: group.termsReference,
          refundPolicyReference: group.refundPolicyReference,
          isQaAcceptance: Boolean(parentOrder?.isQaAcceptance),
          qaAcceptanceRunId: parentOrder?.qaAcceptanceRunId ?? null,
        },
      });
      return { id: created.id, publicReference: created.publicReference };
    },
    createOrderLineEvidence: async ({ marketplaceStoreOrderId, line: evidence }) => {
      const created = await db.marketplaceOrderLine.create({ data: { marketplaceStoreOrderId, checkoutLineSnapshotId: evidence.checkoutLineSnapshotId, productReference: evidence.productReference, variantReference: evidence.variantReference, offerReference: evidence.offerReference, title: evidence.title, variantTitle: evidence.variantTitle, quantity: evidence.quantity, baseUnitPrice: evidence.baseUnitPrice, modifierUnitTotal: evidence.modifierUnitTotal, effectiveUnitPrice: evidence.effectiveUnitPrice, lineTotal: evidence.lineTotal, taxTreatment: evidence.taxTreatment, includedTaxAmount: evidence.includedTaxAmount, modifiers: { create: evidence.modifiers }, financialAllocations: { create: evidence.allocations } } });
      // Phase 21's record starts with immutable origin quantity. It is created
      // with the paid line, never reconstructed from mutable catalog data.
      await db.marketplaceStoreOrderLineFulfilment.create({ data: { publicReference: reference("soline"), marketplaceStoreOrderId, marketplaceOrderLineId: created.id, orderedQuantity: evidence.quantity, confirmedAvailableQuantity: 0, resolvedFulfilmentQuantity: 0, handedOffQuantity: 0, status: "ORDERED", substitutionPreference: "REFUND_IF_UNAVAILABLE" } });
    },
    createSettlementSnapshot: async ({ marketplaceStoreOrderId, paymentId, group }) => { await db.marketplaceSettlementSnapshot.create({ data: { publicReference: reference("msettle"), marketplaceStoreOrderId, sourceCheckoutId: group.settlement.sourceCheckoutId, sourceCheckoutReviewVersion: group.settlement.sourceCheckoutReviewVersion, sourceCheckoutStoreGroupId: group.settlement.sourceCheckoutStoreGroupId, sourceSettlementEvidenceId: group.settlement.sourceSettlementEvidenceId, sourceCommercialFingerprint: group.settlement.sourceCommercialFingerprint, sourcePaymentId: paymentId, settlementVersion: "phase20-v1", commissionPlanReference: group.settlement.commissionPlanReference, commissionPlanVersion: group.settlement.commissionPlanVersion, sellerBasis: group.settlement.sellerBasis, commissionAmount: group.settlement.commissionAmount, storeEarningAmount: group.settlement.storeEarningAmount, deliveryFeeResidual: group.settlement.deliveryFeeResidual, sourceEvidenceFingerprint: group.settlement.sourceEvidenceFingerprint, currency: "ZAR", status: "PENDING" } }); },
    scheduleSettlement: async ({ marketplaceStoreOrderId, group, operationId }) => {
      const snapshot = await db.marketplaceSettlementSnapshot.findFirst({ where: { marketplaceStoreOrderId, settlementVersion: "phase20-v1" }, select: { id: true, sourceEvidenceFingerprint: true } });
      if (!snapshot) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Settlement work cannot be scheduled without the immutable settlement snapshot.");
      const requestHash = createHash("sha256").update(`${marketplaceStoreOrderId}:${snapshot.sourceEvidenceFingerprint}:phase20-v1`).digest("hex");
      await db.marketplaceStoreSettlementJob.create({ data: { publicReference: reference("msettlejob"), marketplaceStoreOrderId, settlementSnapshotId: snapshot.id, settlementVersion: "phase20-v1", operationId, requestHash, status: "PENDING" } });
      void group;
    },
    completeCheckoutAndConvertCart: async (checkoutId: string, cartId: string) => { await db.marketplaceCheckout.update({ where: { id: checkoutId }, data: { status: "COMPLETED", completedAt: new Date() } }); await db.marketplaceCart.update({ where: { id: cartId }, data: { status: "CONVERTED", convertedCheckoutId: checkoutId, version: { increment: 1 } } }); },
  });
}
