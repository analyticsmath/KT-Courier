import { releaseCheckoutPromotions } from "@/lib/promotions/promotion-release.service";
import { recordMarketplaceCancellationAdminAlertInTx } from "@/lib/notifications/marketplace-admin-alerts";
import { checkFirstStoreWelcomeEligibility } from "@/lib/promotions/first-store-welcome.service";
/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma generation is deferred to Phase 26.5. */
import { lockAndCheckStoreQuota } from "@/lib/subscriptions/store-quota.service";
import { marketplaceFreshAdmissionReason } from "./fresh-commerce-admission";
import type { NewCommerceAdmissionContext } from "@/lib/runtime/new-commerce-admission.server";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { releaseMarketplaceWalletReservationInTx } from "@/lib/services/marketplace-wallet-release.service";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import type { MarketplaceReservationRepository, MarketplaceReservationState, ReservationLine } from "@/lib/marketplace-checkout/inventory-reservation.service";

const reference = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;

function state(row: any): MarketplaceReservationState {
  return Object.freeze({ id: row.id, checkoutId: row.checkoutId, status: row.status, commercialFingerprint: row.commercialFingerprint, expiresAt: row.expiresAt, paymentId: row.paymentId, items: Object.freeze(row.items.map((item: any) => Object.freeze({ lineReference: item.id, inventoryLevelId: item.inventoryLevelId, inventoryItemReference: item.inventoryItemReference, locationReference: item.locationReference, quantity: item.quantity }))) });
}

/** Concrete stable-order reservation repository shared by customer and recovery paths. */
export function createPrismaMarketplaceReservationRepository(database: any = prisma, freshAdmission?: NewCommerceAdmissionContext): MarketplaceReservationRepository {
  const transactions = new AsyncLocalStorage<any>();
  const current = () => transactions.getStore() ?? database;
  return Object.freeze({
    transaction: async <T>(work: () => Promise<T>) => transactions.getStore() ? work() : withSerializableRetry<T>(() => database.$transaction((tx: any) => transactions.run(tx, work), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000, maxWait: 10000 })),
    lockCheckout: async (checkoutId) => {
      await current().$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${checkoutId} FOR UPDATE`);
      const checkout = await current().marketplaceCheckout.findUnique({ where: { id: checkoutId }, ...(freshAdmission ? { include: { storeGroups: { select: { storeId: true } } } } : {}) });
      if (checkout && freshAdmission) {
        const block = await marketplaceFreshAdmissionReason(current(), checkout, freshAdmission);
        if (block) throw new MarketplaceCheckoutError("PAYMENT_PREPARATION_BLOCKED", block);
      }
      return checkout ? { id: checkout.id, status: checkout.status, acceptedFingerprint: checkout.acceptedFingerprint, reviewAcceptedAt: checkout.reviewAcceptedAt } : null;
    },
    lockLevelsInStableOrder: async (levelIds) => {
      const ordered = [...new Set(levelIds)].sort();
      if (!ordered.length) return Object.freeze([]);
      await current().$queryRaw(Prisma.sql`SELECT "id" FROM "CatalogInventoryLevel" WHERE "id" IN (${Prisma.join(ordered)}) ORDER BY "id" ASC FOR UPDATE`);
      const rows = await current().catalogInventoryLevel.findMany({ where: { id: { in: ordered }, location: { status: "ACTIVE" } }, orderBy: { id: "asc" } });
      return Object.freeze(rows.map((row: any) => Object.freeze({ id: row.id, onHand: row.onHand, reserved: row.reserved, available: row.available })));
    },
    findActiveReservation: async (checkoutId) => {
      const row = await current().marketplaceInventoryReservation.findFirst({ where: { checkoutId, status: { in: ["ACTIVE", "PAYMENT_PENDING_HOLD", "PAYMENT_UNCERTAIN", "RECONCILIATION_REQUIRED"] } }, include: { items: true }, orderBy: { createdAt: "asc" } });
      if (!row) return null;
      await current().$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceInventoryReservation" WHERE "id" = ${row.id} FOR UPDATE`);
      return state(row);
    },
    lockReservationForRelease: async (checkoutId, reservationId) => {
      const client = transactions.getStore();
      if (!client) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Reservation release requires one active transaction.");
      await client.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "id" = ${checkoutId} FOR UPDATE`);
      await client.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceInventoryReservation" WHERE "id" = ${reservationId} AND "checkoutId" = ${checkoutId} FOR UPDATE`);
      const row = await client.marketplaceInventoryReservation.findFirst({ where: { id: reservationId, checkoutId }, include: { items: true } });
      if (!row) return null;
      // Payment may be linked to checkout before the reservation records its ID.
      // Inspect both bindings while checkout + reservation are locked, rather
      // than accepting a caller's old payment status or an ACTIVE snapshot.
      await client.$queryRaw(Prisma.sql`SELECT "id" FROM "Payment" WHERE "marketplaceCheckoutId" = ${checkoutId} OR "id" = ${row.paymentId ?? ""} ORDER BY "id" FOR UPDATE`);
      await client.$queryRaw(Prisma.sql`SELECT pa."id" FROM "PaymentAttempt" pa JOIN "Payment" p ON p."id" = pa."paymentId" WHERE p."marketplaceCheckoutId" = ${checkoutId} OR p."id" = ${row.paymentId ?? ""} ORDER BY pa."id" FOR UPDATE OF pa`);
      const payments = await client.payment.findMany({ where: { OR: [{ marketplaceCheckoutId: checkoutId }, ...(row.paymentId ? [{ id: row.paymentId }] : [])] }, select: { id: true, status: true, marketplaceCheckoutId: true, subjectType: true, attempts: { select: { status: true } } } });
      const checkout = await client.marketplaceCheckout.findUnique({ where: { id: checkoutId }, select: { status: true } });
      const terminalFailures = ["FAILED", "CANCELLED", "EXPIRED"];
      const unsafe = payments.find((payment: any) => !terminalFailures.includes(payment.status) || payment.attempts.some((attempt: { status: string }) => !terminalFailures.includes(attempt.status)));
      const paymentStatus = unsafe?.status ?? payments[0]?.status ?? null;
      const noPaymentAuthority = !!checkout && ["READY_FOR_REVIEW", "RESERVED", "CANCELLED", "EXPIRED"].includes(checkout.status) && row.status === "ACTIVE" && !row.paymentId;
      const paymentBindingFound = (!row.paymentId || payments.some((payment: any) => payment.id === row.paymentId)) && payments.every((payment: any) => payment.marketplaceCheckoutId === checkoutId && payment.subjectType === "MARKETPLACE_CHECKOUT");
      return { reservation: state(row), paymentStatus, paymentOutcomeKnown: paymentBindingFound && !unsafe && (payments.length > 0 || noPaymentAuthority) };
    },
    releaseWalletReservation: async (checkoutId, reason) => {
      const tx = transactions.getStore();
      if (!tx) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Wallet release requires an active transaction.");
      await releaseMarketplaceWalletReservationInTx(tx, checkoutId, reason);
    },
    createReservation: async (input) => {
      const tx = transactions.getStore();
      if (!tx) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Reservation requires an active transaction.");
      // Multiple checkout reviews can be prepared before stock reservation.
      // Recheck the exclusive welcome offer under the customer lock inside
      // this Serializable transaction, not only while constructing the quote.
      const checkout = await tx.marketplaceCheckout.findUnique({ where: { id: input.checkoutId }, select: { customerUserId: true, merchandiseSubtotal: true, promotionDiscount: true, commercialFingerprint: true, reviewVersion: true } });
      if (checkout?.promotionDiscount?.gt(0)) {
        const operation = await tx.marketplaceCheckoutOperation.findFirst({ where: { checkoutId: input.checkoutId, type: "REVIEW" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { response: true } });
        const review = operation?.response as { commercialFingerprint?: string; reviewVersion?: number; promotionEvidence?: { type?: string; discountAmount?: string } } | null;
        if (!review || review.commercialFingerprint !== input.commercialFingerprint || review.reviewVersion !== checkout.reviewVersion || !review.promotionEvidence) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Discount evidence changed. Review checkout again.");
        if (review.promotionEvidence.type === "FIRST_STORE_WELCOME") {
          const result = await checkFirstStoreWelcomeEligibility(checkout.customerUserId ?? "", checkout.merchandiseSubtotal.toFixed(2), new Date(), tx, input.checkoutId);
          if (!result.eligible || !checkout.promotionDiscount.equals(result.discountAmountZar) ||
              review.promotionEvidence.discountAmount !== result.discountAmountZar) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Your first-store offer is no longer available. Review the updated total before paying.");
        }
      }
      const groups: { storeId: string }[] = await tx.marketplaceCheckoutStoreGroup.findMany({ where: { checkoutId: input.checkoutId }, select: { storeId: true }, orderBy: { storeId: "asc" } });
      const at = new Date();
      for (const group of groups) {
        if (!await lockAndCheckStoreQuota(tx, group.storeId, "STORE_ORDER_QUOTA", at)) throw new MarketplaceCheckoutError("PAYMENT_PREPARATION_BLOCKED", "A store has reached its order capacity for this membership period. Choose another store or try again later.");
      }
      return state(await tx.marketplaceInventoryReservation.create({ data: { publicReference: input.id, checkoutId: input.checkoutId, status: input.status, commercialFingerprint: input.commercialFingerprint, expiresAt: input.expiresAt, paymentId: input.paymentId ?? null, items: { create: input.items.map((item: ReservationLine) => ({ inventoryLevelId: item.inventoryLevelId, inventoryItemReference: item.inventoryItemReference, locationReference: item.locationReference, quantity: item.quantity })) } }, include: { items: true } }));
    },
    updateReservation: async (id, patch) => state(await current().marketplaceInventoryReservation.update({ where: { id }, data: { status: patch.status, paymentId: patch.paymentId, consumedAt: patch.status === "CONSUMED" ? new Date() : undefined, releasedAt: ["RELEASED", "EXPIRED"].includes(patch.status ?? "") ? new Date() : undefined, releaseReason: patch.status === "EXPIRED" ? "CHECKOUT_EXPIRED" : undefined }, include: { items: true } })),
    applyLevelReservation: async (levelId, quantityDelta) => {
      const level = await current().catalogInventoryLevel.findUnique({ where: { id: levelId } });
      if (!level || level.reserved + quantityDelta < 0 || level.available - quantityDelta < 0) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Locked inventory level cannot apply the requested reservation change.");
      await current().catalogInventoryLevel.update({ where: { id: levelId }, data: { reserved: { increment: quantityDelta }, available: { decrement: quantityDelta }, version: { increment: 1 } } });
    },
    applyLevelCommitment: async (levelId, quantity) => {
      const level = await current().catalogInventoryLevel.findUnique({ where: { id: levelId } });
      if (!level || level.reserved < quantity || level.onHand < quantity) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Locked inventory level cannot be committed.");
      await current().catalogInventoryLevel.update({ where: { id: levelId }, data: { reserved: { decrement: quantity }, onHand: { decrement: quantity }, version: { increment: 1 } } });
    },
    appendMovement: async ({ levelId, type, quantityDelta, operationId, reasonCode }) => {
      const level = await current().catalogInventoryLevel.findUnique({ where: { id: levelId }, include: { inventoryItem: { include: { offer: { include: { store: true } } } } } });
      const actorUserId = level?.inventoryItem.offer.store.ownerUserId;
      if (!level || !actorUserId) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Inventory movement lacks canonical store owner evidence.");
      await current().catalogInventoryMovement.create({ data: { publicReference: reference("cim"), inventoryItemId: level.inventoryItemId, locationId: level.locationId, type, quantityDelta, operationId, requestHash: operationId, reasonCode, actorUserId, resultingOnHand: level.onHand } });
    },
    updateCheckout: async (checkoutId, patch) => {
      const tx = current();
      const updated = await tx.marketplaceCheckout.update({ where: { id: checkoutId }, data: { status: patch.status, reservationExpiresAt: patch.reservationExpiresAt, version: { increment: 1 } } });
      if (patch.status === "CANCELLED" || patch.status === "EXPIRED") {
        // Payment and attempt rows are already locked and safe to release.
        // Close every remaining hold for this checkout, including superseded
        // reviews, in the same transaction as stock and wallet restoration.
        const promotions: { id: string }[] = await tx.promotionReservation.findMany({
          where: { checkoutId, status: "RESERVED" }, select: { id: true }, orderBy: { id: "asc" },
        });
        if (promotions.length) {
          const reservationIds = promotions.map(row => row.id);
          const operationId = `close-promotions:${checkoutId}`;
          const result = await releaseCheckoutPromotions({
            reservationIds, operationId, reason: "CHECKOUT_CANCELLATION", now: new Date(),
            requestHash: createHash("sha256").update(JSON.stringify([operationId, reservationIds])).digest("hex"),
          }, tx);
          if (result.releasedIds.length + result.alreadyReleasedIds.length !== reservationIds.length) {
            throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Promotion release requires reconciliation.");
          }
        }
        await recordMarketplaceCancellationAdminAlertInTx(tx, { checkoutId, checkoutReference: updated.publicReference, status: patch.status, isQaAcceptance: updated.isQaAcceptance });
      }
    },
    completeOperation: async ({ checkoutId, operationId, requestHash, type, response }) => {
      const prior = await current().marketplaceCheckoutOperation.findUnique({ where: { checkoutId_operationId: { checkoutId, operationId } } });
      if (prior && prior.requestHash !== requestHash) throw new MarketplaceCheckoutError("CHECKOUT_OPERATION_CONFLICT", "Reservation operation ID is bound to different immutable checkout evidence.");
      if (!prior) await current().marketplaceCheckoutOperation.create({ data: { checkoutId, operationId, requestHash, type, response } });
    },
  });
}
