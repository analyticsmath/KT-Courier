/* eslint-disable @typescript-eslint/no-explicit-any -- the Phase 21 schema is intentionally not generated before Phase 26.5. */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { OrderSource, OrderStatus } from "@/types/db";
import { generateOrderNumber } from "@/lib/utils/order-number";
import { assertMarketplaceDigitalFunding, marketplaceDigitalReceiptInclude } from "@/lib/marketplace-checkout/payment-funding";
import {
  assertMarketplaceStoreOrderEligibility,
  resolveMarketplaceStoreOrderPaymentMode,
  MarketplaceDispatchEligibilityError,
} from "./marketplace-dispatch-contract.service";
import { createCashOnDeliveryObligationWithinTransaction, activateDepositCashOnDeliveryWithinTransaction } from "./cash-on-delivery.service";
import { isFrozenCourierQuote } from "@/lib/marketplace-checkout/frozen-courier-quote";

export class MarketplaceCourierOrderError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "MarketplaceCourierOrderError"; }
}

/**
 * The canonical courier `Order` aggregate creation boundary for a paid
 * marketplace store order. Phase 21 calls this service; it never creates an
 * Order itself and it never creates a Payment.
 */
export async function createMarketplaceCourierOrderFromFrozenEvidence(input: Readonly<{
  storeOrderReference: string;
  deliveryQuoteReference: string;
  deliveryQuoteVersion: string;
  operationId: string;
}>) {
  const orderNumber = await generateOrderNumber();
  return withLedgerRetry(() => prisma.$transaction(async (tx) => {
    const database = tx as any;
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "MarketplaceStoreOrder" WHERE "publicReference" = ${input.storeOrderReference} FOR UPDATE`);
    if (locked.length !== 1) throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_STORE_ORDER_NOT_FOUND", "Marketplace store order was not found.");
    const storeOrder = await database.marketplaceStoreOrder.findUnique({
      where: { id: locked[0].id },
      include: {
        marketplaceOrder: {
          include: {
            checkout: {
              include: { addressSnapshot: true, contactSnapshot: true },
            },
          },
        },
        checkoutStoreGroup: {
          include: {
            store: {
              include: { defaultPickupAddress: true },
            },
          },
        },
        deliveryBridge: true,
        cancellationRequests: {
          where: {
            status: { in: ["REQUESTED", "APPROVED", "RECONCILIATION_REQUIRED"] },
          },
          select: { id: true, status: true },
        },
      },
    });
    if (!storeOrder) throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_STORE_ORDER_NOT_FOUND", "Marketplace store order was not found.");
    const group = storeOrder.checkoutStoreGroup;
    const { isCod, paymentPlan } = resolveMarketplaceStoreOrderPaymentMode(storeOrder);

    try {
      assertMarketplaceStoreOrderEligibility(storeOrder, {
        stage: "COURIER_ORDER_CREATION",
        isCod,
      });
    } catch (err: unknown) {
      if (err instanceof MarketplaceDispatchEligibilityError) {
        throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_ORDER_INELIGIBLE", err.message);
      }
      throw err;
    }

    if (storeOrder.deliveryBridge?.courierOrderId && storeOrder.deliveryBridge.courierOrderReference) return Object.freeze({ courierOrderId: storeOrder.deliveryBridge.courierOrderId, courierOrderReference: storeOrder.deliveryBridge.courierOrderReference, replayed: true });
    const checkout = storeOrder.marketplaceOrder.checkout;
    const pickup = group.store.defaultPickupAddress;
    const destination = checkout.addressSnapshot;
    if (group.fulfilmentMode !== "COURIER_DELIVERY" || group.deliveryQuoteReference !== input.deliveryQuoteReference || group.deliveryQuoteVersion !== input.deliveryQuoteVersion || !group.pickupLocationReference || !pickup || !destination) throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_FROZEN_EVIDENCE_INVALID", "Frozen Phase 6 quote, pickup location or Phase 20 destination evidence is unavailable.");
    const quote = await tx.pricingQuote.findUnique({ where: { id: input.deliveryQuoteReference } });
    if (!quote || !isFrozenCourierQuote({ quote, storeId: storeOrder.storeId, reference: input.deliveryQuoteReference, version: input.deliveryQuoteVersion })) throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_FROZEN_QUOTE_INVALID", "Frozen delivery quote cannot be bound to a canonical courier order.");
    const existingCourierOrder = await tx.order.findUnique({ where: { pricingQuoteId: quote.id }, select: { id: true, orderNumber: true, pricingSnapshot: true } });
    if (existingCourierOrder && (existingCourierOrder.pricingSnapshot as any)?.marketplaceStoreOrderReference === storeOrder.publicReference) return Object.freeze({ courierOrderId: existingCourierOrder.id, courierOrderReference: existingCourierOrder.orderNumber, replayed: true });
    if (existingCourierOrder) throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_QUOTE_ALREADY_BOUND", "Frozen quote is already bound to another courier order.");
    const [pickupAddress, dropoffAddress] = await Promise.all([
      tx.address.create({ data: { type: "PICKUP", line1: pickup.line1, line2: pickup.line2, city: pickup.city, province: pickup.province, postalCode: pickup.postalCode, country: pickup.country, accessNotes: pickup.accessNotes, formattedAddress: pickup.formattedAddress, placeId: pickup.placeId, latitude: pickup.latitude, longitude: pickup.longitude } }),
      tx.address.create({ data: { type: "DROPOFF", contactName: destination.recipientName, line1: destination.line1, line2: destination.line2, city: destination.city, province: destination.province, postalCode: destination.postalCode, country: destination.country, accessNotes: destination.deliveryInstructions, latitude: (destination.protectedCoordinates as any)?.latitude ?? null, longitude: (destination.protectedCoordinates as any)?.longitude ?? null } }),
    ]);
    const serviceDefinition = quote.deliveryType
      ? await (tx as any).deliveryServiceDefinition.findFirst({
          where: {
            stableKey: quote.deliveryType,
            status: "ACTIVE",
            effectiveFrom: { lte: quote.createdAt ?? new Date() },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: quote.createdAt ?? new Date() } }],
          },
          orderBy: { versionNumber: "desc" },
        })
      : null;

    const payment = await tx.payment.findUnique({
      where: { id: storeOrder.marketplaceOrder.paymentId },
      include: marketplaceDigitalReceiptInclude,
    });

    if (isCod) {
      const groupCount = await database.marketplaceStoreOrder.count({ where: { marketplaceOrderId: storeOrder.marketplaceOrderId } });
      if (groupCount !== 1 || !new Prisma.Decimal(paymentPlan!.authoritativeTotal).equals(storeOrder.groupTotal) || !payment || payment.marketplaceCheckoutId !== checkout.id || payment.marketplaceOrderId !== storeOrder.marketplaceOrderId) throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_PAYMENT_INVALID", "Cash requires a source-bound single-store deposit.");
      try {
        await assertMarketplaceDigitalFunding(tx, payment, paymentPlan!.digitalRequired);
      } catch (err: unknown) {
        throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_PAYMENT_INVALID", err instanceof Error ? err.message : "Digital deposit receipt is invalid.");
      }
    } else {
      if (!payment || payment.marketplaceCheckoutId !== checkout.id || payment.marketplaceOrderId !== storeOrder.marketplaceOrderId) {
        throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_PAYMENT_INVALID", "Prepaid store order requires a matching source-bound payment.");
      }
      if (payment.status !== "SUCCEEDED" || payment.currency !== "ZAR") {
        throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_PAYMENT_INVALID", "Prepaid payment is not succeeded or currency is invalid.");
      }
      try {
        const requiredAmount = storeOrder.marketplaceOrder.digitalRequired.toFixed(2);
        await assertMarketplaceDigitalFunding(tx, payment, requiredAmount);
      } catch (err: unknown) {
        throw new MarketplaceCourierOrderError("MARKETPLACE_COURIER_PAYMENT_INVALID", err instanceof Error ? err.message : "Digital receipt verification failed for prepaid courier order.");
      }
    }
    const resolvedDeliveryType = serviceDefinition?.stableKey ?? quote.deliveryType ?? "SAME_DAY";

    const courierOrder = await tx.order.create({ data: {
      orderNumber, source: OrderSource.STORE, status: OrderStatus.CONFIRMED, deliveryType: resolvedDeliveryType as any, currency: "ZAR",
      customerId: storeOrder.marketplaceOrder.customerUserId, storeId: storeOrder.storeId, pickupAddressId: pickupAddress.id, dropoffAddressId: dropoffAddress.id,
      recipientName: destination.recipientName, recipientEmail: checkout.contactSnapshot?.email ?? null, recipientPhone: checkout.contactSnapshot?.phone ?? null, parcelDescription: `Marketplace store order ${storeOrder.publicReference}`, parcelCount: 1,
      scheduledFor: storeOrder.scheduledFulfilmentAt ?? null, priceEstimate: group.deliveryFee, pricingQuoteId: quote.id,
      isQaAcceptance: Boolean((storeOrder as { isQaAcceptance?: boolean }).isQaAcceptance),
      qaAcceptanceRunId: (storeOrder as { qaAcceptanceRunId?: string | null }).qaAcceptanceRunId ?? null,
      pricingSubtotal: quote.subtotal, pricingTaxAmount: quote.taxAmount, pricingTaxRate: quote.taxRate,
      pricingSnapshot: {
        source: "PHASE21_FROZEN_MARKETPLACE_QUOTE",
        deliveryQuoteReference: input.deliveryQuoteReference,
        deliveryQuoteVersion: input.deliveryQuoteVersion,
        marketplaceStoreOrderReference: storeOrder.publicReference,
        prepaidMarketplacePayment: !isCod,
        marketplacePaymentPlan: paymentPlan as Prisma.InputJsonValue | null,
        deliveryServiceDefinition: serviceDefinition ? {
          id: serviceDefinition.id,
          stableKey: serviceDefinition.stableKey,
          versionNumber: serviceDefinition.versionNumber,
          displayName: serviceDefinition.displayName,
          operationalMode: serviceDefinition.operationalMode,
        } : null,
      },
      deliveryRegionId: quote.destinationRegionId, distanceMeters: quote.distanceMeters, durationSeconds: quote.durationSeconds, routeCalculatedAt: quote.createdAt, routeProvider: quote.routeProvider,
      statusHistory: { create: { status: OrderStatus.CONFIRMED, note: isCod
        ? "Marketplace delivery confirmed. Collect the outstanding cash balance at delivery."
        : "Marketplace delivery confirmed with verified prepayment." } },
    } });
    if (isCod && payment && paymentPlan) {
      await createCashOnDeliveryObligationWithinTransaction(tx, { orderId: courierOrder.id, paymentId: payment.id, policyMode: "DEPOSIT_PLUS_COD", authoritativePayable: paymentPlan.authoritativeTotal, digitalRequired: paymentPlan.digitalRequired, policyEvidence: paymentPlan, isQaAcceptance: Boolean(payment.isQaAcceptance) });
      const verifiedReference =
        payment.successWebhookEventId ??
        payment.successfulAttempt?.providerReference ??
        payment.publicReference;
      await activateDepositCashOnDeliveryWithinTransaction(tx, { orderId: courierOrder.id, paymentId: payment.id, amount: payment.amount, verifiedEventReference: verifiedReference, ...((payment.metadata as Record<string, unknown> | null)?.walletSplit === true ? { marketplaceStoreOrderId: storeOrder.id } : {}) });
    }
    return Object.freeze({ courierOrderId: courierOrder.id, courierOrderReference: courierOrder.orderNumber, replayed: false });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

type MarketplaceBridgeRow = Readonly<{
  bridgeId: string;
  storeOrderId: string;
  preparationStatus: string;
  resolutionStatus: string;
}>;

type CourierProjectionStatus = "DRIVER_ASSIGNED" | "PICKED_UP" | "IN_TRANSIT" | "DELIVERY_ATTEMPTED" | "DELIVERED" | "FAILED";

function projectedStoreStatus(status: CourierProjectionStatus): string {
  switch (status) {
    case "DRIVER_ASSIGNED": return "HANDOFF_IN_PROGRESS";
    case "PICKED_UP": return "HANDED_OFF_TO_COURIER";
    case "IN_TRANSIT": return "IN_TRANSIT";
    case "DELIVERY_ATTEMPTED": return "DELIVERY_ATTEMPTED";
    case "DELIVERED": return "DELIVERED";
    case "FAILED": return "RECONCILIATION_REQUIRED";
  }
}

/**
 * Projects courier execution into the single MarketplaceStoreOrder bridge in
 * the same transaction as the canonical courier mutation. It never alters a
 * marketplace commercial record or manually advances the parent order.
 */
export async function projectMarketplaceCourierExecutionInTx(
  tx: Prisma.TransactionClient,
  input: Readonly<{
    courierOrderId: string;
    status: CourierProjectionStatus;
    operationId: string;
    actorUserId: string;
  }>,
): Promise<boolean> {
  const rows = await tx.$queryRaw<MarketplaceBridgeRow[]>(Prisma.sql`
    SELECT bridge."id" AS "bridgeId", store."id" AS "storeOrderId",
      store."preparationStatus", store."resolutionStatus"
    FROM "MarketplaceStoreOrderDeliveryBridge" bridge
    JOIN "MarketplaceStoreOrder" store ON store."id" = bridge."marketplaceStoreOrderId"
    WHERE bridge."courierOrderId" = ${input.courierOrderId}
    FOR UPDATE OF bridge, store
  `);
  const bridge = rows[0];
  if (!bridge) return false;

  const bridgeStatus = input.status === "PICKED_UP" ? "HANDED_OFF" : input.status;
  const derivedStatus = projectedStoreStatus(input.status);
  await tx.$executeRaw(Prisma.sql`
    UPDATE "MarketplaceStoreOrderDeliveryBridge"
    SET "status" = ${bridgeStatus}::"StoreOrderDeliveryBridgeStatus", "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = ${bridge.bridgeId}
  `);
  if (input.status === "FAILED") {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "MarketplaceStoreOrder"
      SET "deliveryBridgeStatus" = 'FAILED', "resolutionStatus" = 'RECONCILIATION_REQUIRED',
        "financialResolutionStatus" = 'RECONCILIATION_REQUIRED',
        "derivedStatus" = ${derivedStatus}::"StoreOrderDerivedStatus",
        "operationalVersion" = "operationalVersion" + 1
      WHERE "id" = ${bridge.storeOrderId}
    `);
  } else {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "MarketplaceStoreOrder"
      SET "deliveryBridgeStatus" = ${bridgeStatus}::"StoreOrderDeliveryBridgeStatus",
        "derivedStatus" = ${derivedStatus}::"StoreOrderDerivedStatus",
        "operationalVersion" = "operationalVersion" + 1
      WHERE "id" = ${bridge.storeOrderId}
    `);
  }

  const eventType = `COURIER_${input.status}`;
  const evidence = JSON.stringify({ courierOrderId: input.courierOrderId, status: input.status });
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "MarketplaceStoreOrderHistory"
      ("id", "marketplaceStoreOrderId", "operationId", "eventType", "actorUserId", "safeEvidence", "createdAt")
    VALUES
      (${`msoh_${randomUUID().replaceAll("-", "")}`}, ${bridge.storeOrderId}, ${input.operationId}, ${eventType}, ${input.actorUserId}, ${evidence}::jsonb, CURRENT_TIMESTAMP)
    ON CONFLICT ("marketplaceStoreOrderId", "operationId", "eventType") DO NOTHING
  `);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "MarketplaceStoreOrderEventIntent"
      ("id", "publicReference", "marketplaceStoreOrderId", "eventType", "payload", "dedupeKey", "createdAt")
    VALUES
      (${`msoei_${randomUUID().replaceAll("-", "")}`}, ${`soevt_${randomUUID().replaceAll("-", "")}`}, ${bridge.storeOrderId}, ${eventType}, ${evidence}::jsonb, ${`${bridge.storeOrderId}:${input.operationId}:${eventType}`}, CURRENT_TIMESTAMP)
    ON CONFLICT ("dedupeKey") DO NOTHING
  `);
  return true;
}
