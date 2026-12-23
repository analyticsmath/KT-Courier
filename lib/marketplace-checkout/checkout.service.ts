import { currentPaymentReservationQuery } from "./payment-reservation";
import { buyerPaymentWindow, currentMarketplacePaymentResult, latestPaymentAttemptQuery } from "./marketplace-payment-resume";
/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 20 delegates remain dynamic until Prisma generation is permitted in Phase 26.5. */
import { sameCheckoutLocation } from "./customer-checkout-prefill";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import {
  assertCheckoutTotals,
  canonicalMarketplaceFingerprint,
  CHECKOUT_LIVE_STATUSES,
  parseZarToCents,
  centsToZar,
} from "@/lib/marketplace-checkout/policy";
import { assertMarketplaceCheckoutProductionReady } from "@/lib/marketplace-checkout/production-lock";
import {
  resolveQaAcceptanceSessionContext,
  resolveQaVisibleStoreIdsForViewer,
} from "@/lib/qa-acceptance/access";
import { resolveMarketplaceOperationApproval } from "@/lib/marketplace-checkout/controlled-acceptance-bridge";
import { resolveMarketplaceCheckoutProductionComposition } from "@/lib/marketplace-checkout/composition-root";
import { createPrismaMarketplacePaymentPreparationRepository } from "@/lib/marketplace-checkout/prisma-marketplace-payment-preparation.repository";
import {
  createPhase10And11MarketplacePaymentOrchestrator,
  prepareMarketplaceCheckoutPayment,
} from "@/lib/marketplace-checkout/marketplace-payment-preparation.service";
import { marketplaceAdmissionContext } from "./fresh-commerce-admission";
import { createPrismaMarketplaceReservationRepository } from "@/lib/marketplace-checkout/prisma-marketplace-reservation.repository";
import {
  releaseMarketplaceCheckoutReservation,
  reserveMarketplaceCheckoutInventory,
} from "@/lib/marketplace-checkout/inventory-reservation.service";
import { isLocalFullFlowAllowed } from "@/lib/testing/safe-postgres-validator";
import { settleAndFinalizeLocalDemoPayment } from "@/lib/marketplace-checkout/local-demo-payment-settlement.service";
import { onVerifiedMarketplacePaymentSucceededInProduction } from "@/lib/marketplace-checkout/marketplace-payment-success-hook.service";
import { PaymentError } from "@/lib/payments/errors";
import type { PaymentChannel } from "@/lib/payments/providers/payment-provider-adapter";
import { isPaystackEftChannelApproved } from "@/lib/payments/providers/paystack/paystack-config";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import type { CartOwner } from "@/lib/marketplace-checkout/cart.service";
import {
  ownerWhere,
  resolveMarketplaceCartLine,
} from "@/lib/marketplace-checkout/cart.service";
import { geocodeSouthAfricanAddress } from "@/lib/maps/geocode.service";
import { runCheckoutCommand } from "./checkout-command-receipt";
import { assertAcceptedCheckoutEvidence } from "./accepted-checkout-evidence";
import { checkDeliveryZone } from "@/lib/maps/delivery-zone.service";

type Delegate = {
  findFirst: (args: unknown) => Promise<any>;
  findUnique: (args: unknown) => Promise<any>;
  create: (args: unknown) => Promise<any>;
  update: (args: unknown) => Promise<any>;
};
type Database = Record<string, Delegate> & {
  $transaction: <T>(
    work: (tx: Database) => Promise<T>,
    options?: { isolationLevel: "Serializable" },
  ) => Promise<T>;
  $queryRaw: <T>(query: Prisma.Sql) => Promise<T>;
};
const database = prisma as unknown as Database;
const ref = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
function table(name: string, db = database): Delegate {
  const value = db[name];
  if (!value)
    throw new MarketplaceCheckoutError(
      "CHECKOUT_NOT_FOUND",
      "Marketplace checkout schema is not available in this runtime.",
    );
  return value;
}

export type CheckoutOwner = CartOwner;
export type CheckoutOperation = {
  operationId: string;
  requestHash: string;
  expectedVersion: number;
};

export async function getMarketplaceCheckoutForOwner(
  reference: string,
  owner: CheckoutOwner,
  db = database,
): Promise<any> {
  const checkout = await table("marketplaceCheckout", db).findFirst({
    where: {
      publicReference: reference,
      ...(owner.type === "CUSTOMER"
        ? { customerUserId: owner.userId }
        : { guestAccessTokenHash: owner.guestTokenHash }),
    },
    include: {
      storeGroups: {
        include: {
          store: { select: { name: true, slug: true } },
          lines: { include: { modifiers: true } },
        },
      },
      changes: true,
      reservations: currentPaymentReservationQuery,
      payment: { select: {
        id: true, status: true, provider: true, metadata: true,
        latestAttemptNumber: true, attempts: latestPaymentAttemptQuery,
      } },
      marketplaceOrder: { select: { publicReference: true, customerUserId: true, guestConfirmationHash: true } },
      contactSnapshot: { select: { recipientName: true, email: true, phone: true, preferredContactMethod: true } },
      addressSnapshot: { select: { recipientName: true, line1: true, line2: true, suburb: true, city: true, province: true, postalCode: true, country: true, deliveryInstructions: true } },
    },
  });
  if (!checkout)
    throw new MarketplaceCheckoutError(
      "CHECKOUT_ACCESS_DENIED",
      "Checkout is unavailable.",
    );
  if (checkout.status === "RESERVED" && !checkout.payment && new Prisma.Decimal(checkout.promotionDiscount ?? 0).gt(0)) {
    const promotion = await table("promotionReservation", db).findFirst({
      where: { checkoutId: checkout.id, checkoutReviewVersion: checkout.reviewVersion, status: "RESERVED" },
      orderBy: { expiresAt: "asc" },
      select: { expiresAt: true },
    });
    // The welcome offer can be applied without a campaign reservation.
    if (promotion) return { ...checkout, promotionExpiresAt: promotion.expiresAt };
  }
  return checkout;
}

function addCents(left: string, right: string): string {
  let carry = 0;
  let result = "";
  let i = left.length - 1;
  let j = right.length - 1;
  while (i >= 0 || j >= 0 || carry) {
    const n =
      (i >= 0 ? Number(left[i--]) : 0) +
      (j >= 0 ? Number(right[j--]) : 0) +
      carry;
    result = `${n % 10}${result}`;
    carry = Math.floor(n / 10);
  }
  return result.replace(/^0+(?=\d)/, "");
}
function lineTotal(unit: string, quantity: number): string {
  let total = "0";
  const cents = parseZarToCents(unit);
  for (let index = 0; index < quantity; index += 1)
    total = addCents(total, cents);
  return centsToZar(total);
}

export async function createMarketplaceCheckout(
  input: { cartReference: string; owner: CheckoutOwner },
  db = database,
): Promise<any> {
  return withSerializableRetry(async () => {
    const carts = table("marketplaceCart", db);
    const checkouts = table("marketplaceCheckout", db);
    const cart = await carts.findFirst({
      where: {
        publicReference: input.cartReference,
        ...ownerWhere(input.owner),
      },
      include: {
        storeGroups: { include: { lines: { include: { modifiers: true } } } },
      },
    });
    if (!cart)
      throw new MarketplaceCheckoutError(
        "CART_ACCESS_DENIED",
        "Cart is unavailable.",
      );
    const existing = await checkouts.findFirst({
      where: { cartId: cart.id, status: { in: [...CHECKOUT_LIVE_STATUSES] } },
    });
    if (existing) return existing;
    if (cart.status !== "ACTIVE")
      throw new MarketplaceCheckoutError(
        "CART_MUTATION_NOT_ALLOWED",
        "Cart cannot start checkout.",
      );
    if (!cart.storeGroups.length)
      throw new MarketplaceCheckoutError("CART_LINE_INVALID", "Cart is empty.");
    const cartStoreIds = [...new Set((cart.storeGroups as Array<{ storeId: string }>).map((g) => g.storeId))];
    let qaAcceptanceRunId: string | null = null;
    let isQaCheckout = false;
    const storeDelegate = table("store", db) as unknown as {
      findMany?: (args: unknown) => Promise<Array<{ id: string; isQaAcceptance?: boolean }>>;
    };
    if (cartStoreIds.length > 0 && typeof storeDelegate?.findMany === "function") {
      const storeRows = await storeDelegate.findMany({
        where: { id: { in: cartStoreIds } },
        select: { id: true, isQaAcceptance: true },
      });
      const qaCount = storeRows.filter((s: { isQaAcceptance?: boolean }) => Boolean(s.isQaAcceptance)).length;
      if (qaCount > 0 && qaCount !== storeRows.length) {
        throw new MarketplaceCheckoutError("CART_LINE_INVALID", "QA acceptance items cannot be combined with standard store items.");
      }
      if (qaCount > 0) {
        if (input.owner.type !== "CUSTOMER") {
          throw new MarketplaceCheckoutError("CART_ACCESS_DENIED", "QA acceptance checkout requires an enrolled customer session.");
        }
        const [qaCtx, visibleStoreIds] = await Promise.all([
          resolveQaAcceptanceSessionContext(input.owner.userId),
          resolveQaVisibleStoreIdsForViewer(input.owner.userId),
        ]);
        if (!qaCtx || !cartStoreIds.every((id) => visibleStoreIds.includes(id))) {
          throw new MarketplaceCheckoutError("CART_ACCESS_DENIED", "Cart is unavailable.");
        }
        isQaCheckout = true;
        qaAcceptanceRunId = qaCtx.activeRunId;
      } else if (input.owner.type === "CUSTOMER") {
        const userDelegate = table("user", db) as unknown as {
          findUnique?: (args: unknown) => Promise<{ isQaAcceptance?: boolean } | null>;
        };
        if (typeof userDelegate?.findUnique === "function") {
          const customerRow = await userDelegate
            .findUnique({ where: { id: input.owner.userId }, select: { isQaAcceptance: true } })
            .catch(() => null);
          if (customerRow?.isQaAcceptance) {
            throw new MarketplaceCheckoutError(
              "CART_ACCESS_DENIED",
              "QA acceptance accounts cannot check out live commercial storefronts.",
            );
          }
        }
      }
    }
    const lineQaOptions = isQaCheckout && input.owner.type === "CUSTOMER"
      ? { qaUserId: input.owner.userId }
      : undefined;
    const groups: any[] = [];
    let merchandise = "0";
    let modifiers = "0";
    for (const cartGroup of cart.storeGroups) {
      const snapshots: any[] = [];
      for (const cartLine of cartGroup.lines) {
        const source = await resolveMarketplaceCartLine({
          offerReference: cartLine.offerPublicReference,
          variantReference: cartLine.variantPublicReference,
          quantity: cartLine.quantity,
          modifiers: cartLine.modifiers.map((modifier: any) => ({
            groupReference: modifier.modifierGroupPublicReference,
            optionReference: modifier.modifierOptionPublicReference,
            quantity: modifier.quantity,
          })),
        }, undefined, lineQaOptions);
        const modifierUnit = source.modifiers.reduce(
          (sum, modifier) =>
            addCents(sum, parseZarToCents(lineTotal(modifier.priceDelta, modifier.quantity))),
          "0",
        );
        const modifierUnitZar = centsToZar(modifierUnit);
        const effective = centsToZar(
          addCents(parseZarToCents(source.unitPrice), modifierUnit),
        );
        const baseLine = lineTotal(source.unitPrice, source.quantity);
        const modifierLine = lineTotal(modifierUnitZar, source.quantity);
        const total = lineTotal(effective, source.quantity);
        merchandise = addCents(merchandise, parseZarToCents(baseLine));
        modifiers = addCents(modifiers, parseZarToCents(modifierLine));
        snapshots.push({
          productReference: source.productReference,
          variantReference: source.variantReference,
          offerReference: source.offerReference,
          storeReference: cartGroup.storeId,
          productTitle: source.productTitle ?? source.productReference,
          variantTitle: source.variantTitle ?? source.variantReference,
          quantity: source.quantity,
          sellingUnit: source.sellingUnit,
          publicationVersion: source.publicationVersion,
          priceVersion: source.priceVersion,
          baseUnitPrice: source.unitPrice,
          modifierUnitTotal: modifierUnitZar,
          effectiveUnitPrice: effective,
          lineTotal: total,
          currency: "ZAR",
          taxTreatment: "SOURCE_PRICE_INCLUDES_TAX",
          modifiers: {
            create: source.modifierSnapshots ?? source.modifiers.map((modifier) => ({
              groupReference: modifier.groupReference,
              groupName: modifier.groupReference,
              optionReference: modifier.optionReference,
              optionName: modifier.optionReference,
              quantity: modifier.quantity,
              priceDelta: modifier.priceDelta,
              totalContribution: lineTotal(
                modifier.priceDelta,
                modifier.quantity,
              ),
              sourceVersion: "phase18",
            })),
          },
        });
      }
      groups.push({
        storeId: cartGroup.storeId,
        fulfilmentMode: cartGroup.fulfilmentMode,
        merchandiseSubtotal: centsToZar(
          snapshots.reduce(
            (sum, item) =>
              addCents(
                sum,
                parseZarToCents(lineTotal(item.baseUnitPrice, item.quantity)),
              ),
            "0",
          ),
        ),
        modifierSubtotal: centsToZar(
          snapshots.reduce(
            (sum, item) =>
              addCents(
                sum,
                parseZarToCents(
                  lineTotal(item.modifierUnitTotal, item.quantity),
                ),
              ),
            "0",
          ),
        ),
        deliveryFee: "0.00",
        groupTotal: centsToZar(
          snapshots.reduce(
            (sum, item) => addCents(sum, parseZarToCents(item.lineTotal)),
            "0",
          ),
        ),
        status: "QUOTE_EXPIRED",
        snapshots,
      });
    }
    const merchandiseSubtotal = centsToZar(merchandise);
    const modifierSubtotal = centsToZar(modifiers);
    const grandTotal = centsToZar(addCents(merchandise, modifiers));
    assertCheckoutTotals({
      merchandiseSubtotal,
      modifierSubtotal,
      deliveryFeeTotal: "0.00",
      grandTotal,
    });
    const commercialFingerprint = canonicalMarketplaceFingerprint({
      cartReference: cart.publicReference,
      ownerType: input.owner.type,
      groups: groups.map((group) => ({
        storeId: group.storeId,
        lines: group.snapshots.map((line: any) => ({
          offerReference: line.offerReference,
          variantReference: line.variantReference,
          quantity: line.quantity,
          priceVersion: line.priceVersion,
          modifierUnitTotal: line.modifierUnitTotal,
        })),
      })),
      reservationPolicyVersion: "phase20-v1",
      currency: "ZAR",
    });

    const checkout = await checkouts.create({
      data: {
        publicReference: ref("checkout"),
        cartId: cart.id,
        customerUserId:
          input.owner.type === "CUSTOMER" ? input.owner.userId : null,
        guestAccessTokenHash:
          input.owner.type === "GUEST" ? input.owner.guestTokenHash : null,
        status: "CHANGES_REQUIRED",
        currency: "ZAR",
        merchandiseSubtotal,
        modifierSubtotal,
        deliveryFeeTotal: "0.00",
        grandTotal,
        commercialFingerprint,
        isQaAcceptance: isQaCheckout,
        qaAcceptanceRunId,
        storeGroups: {
          create: groups.map((group) => ({
            storeId: group.storeId,
            fulfilmentMode: group.fulfilmentMode,
            pickupLocationReference: `loc_${group.storeId}`,
            merchandiseSubtotal: group.merchandiseSubtotal,
            modifierSubtotal: group.modifierSubtotal,
            deliveryFee: group.deliveryFee,
            groupTotal: group.groupTotal,
            status: group.status,
          })),
        },
      },
      include: { storeGroups: true },
    });

    const lineSnapshotsTable = table("marketplaceCheckoutLineSnapshot", db);
    for (const groupData of groups) {
      const createdGroup = checkout.storeGroups.find(
        (sg: any) => sg.storeId === groupData.storeId,
      );
      if (!createdGroup) continue;
      for (const snapshot of groupData.snapshots) {
        await lineSnapshotsTable.create({
          data: {
            ...snapshot,
            checkoutId: checkout.id,
            storeGroupId: createdGroup.id,
          },
        });
      }
    }

    await carts.update({
      where: { id: cart.id },
      data: { status: "CHECKOUT_LOCKED", version: { increment: 1 } },
    });
    return checkouts.findUnique({
      where: { id: checkout.id },
      include: {
        storeGroups: { include: { lines: { include: { modifiers: true } } } },
      },
    });
  });
}

export async function updateMarketplaceCheckoutContact(
  input: {
    reference: string;
    owner: CheckoutOwner;
    operation: CheckoutOperation;
    contact: {
      recipientName: string;
      email: string;
      phone: string;
      preferredContactMethod?: string;
    };
  },
  db = database,
): Promise<any> {
  validateContact(input.contact);
  await readMutableCheckout(input, db);
  return updateCheckoutSnapshot(input, "contact", db);
}

export async function updateMarketplaceCheckoutAddress(
  input: {
    reference: string;
    owner: CheckoutOwner;
    operation: CheckoutOperation;
    address: {
      savedAddressId?: string;
      placeId?: string;
      latitude?: number;
      longitude?: number;
      recipientName: string;
      line1: string;
      line2?: string;
      suburb?: string;
      city: string;
      province: string;
      postalCode?: string;
      deliveryInstructions?: string;
      serviceAreaReference?: string;
    };
  },
  db = database,
): Promise<any> {
  validateAddress(input.address);
  // Authorize and reject frozen checkouts before invoking the external maps provider.
  await readMutableCheckout(input, db);
  if (
    !input.address.placeId &&
    (input.address.latitude !== undefined || input.address.longitude !== undefined)
  ) {
    // Saved coordinates without a Place ID are accepted only in trusted customer
    // account context when they match the customer's persisted saved address record.
    if (input.owner.type !== "CUSTOMER" || !input.address.savedAddressId) {
      throw new MarketplaceCheckoutError(
        "CART_LINE_INVALID",
        "Select the delivery address again to confirm its map location.",
      );
    }
    const saved = await (db as any).address?.findFirst?.({
      where: {
        id: input.address.savedAddressId,
        userId: input.owner.userId,
        storeId: null,
      },
    });
    const savedLat = saved?.latitude != null ? Number(saved.latitude) : NaN;
    const savedLng = saved?.longitude != null ? Number(saved.longitude) : NaN;
    const markerMatches =
      Number.isFinite(savedLat) &&
      Number.isFinite(savedLng) &&
      input.address.latitude !== undefined &&
      input.address.longitude !== undefined &&
      Math.abs(savedLat - input.address.latitude) <= 0.00001 &&
      Math.abs(savedLng - input.address.longitude) <= 0.00001;
    if (
      !saved ||
      !markerMatches ||
      !sameCheckoutLocation(saved, input.address)
    ) {
      throw new MarketplaceCheckoutError(
        "CART_LINE_INVALID",
        "The saved address coordinates no longer match the entered street address. Please confirm the map location.",
      );
    }
  }
  let providerUnavailable = false;
  const protectedCoordinates = await geocodeSouthAfricanAddress(input.address, undefined, {
    onFailure: reason => { providerUnavailable = reason === "PROVIDER_UNAVAILABLE"; },
  });
  if (providerUnavailable) {
    throw new MarketplaceCheckoutError("GEOCODING_UNAVAILABLE", "Address verification is temporarily unavailable. Please retry shortly or contact support.");
  }
  if (!protectedCoordinates) {
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "Delivery address could not be located. Check the street address and try again.",
    );
  }
  const coverage = await checkDeliveryZone(
    protectedCoordinates.latitude,
    protectedCoordinates.longitude,
  );
  if (
    !coverage.matched ||
    !coverage.regionId ||
    coverage.withinMaxDistance !== true
  ) {
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "Delivery is not available at this address in the currently active service areas.",
    );
  }
  return updateCheckoutSnapshot(
    {
      ...input,
      address: {
        recipientName: input.address.recipientName,
        line1: input.address.line1,
        line2: input.address.line2,
        suburb: input.address.suburb,
        city: input.address.city,
        province: input.address.province,
        postalCode: input.address.postalCode,
        deliveryInstructions: input.address.deliveryInstructions,
        protectedCoordinates,
        serviceAreaReference: coverage.regionId,
      },
    },
    "address",
    db,
  );
}

const EDITABLE_CHECKOUT_STATUSES = [
  "CREATED",
  "VALIDATING",
  "CHANGES_REQUIRED",
  "READY_FOR_REVIEW",
];

async function readMutableCheckout(input: any, db: Database): Promise<any> {
  const checkout = await table("marketplaceCheckout", db).findFirst({
    where: {
      publicReference: input.reference,
      ...(input.owner.type === "CUSTOMER"
        ? { customerUserId: input.owner.userId }
        : { guestAccessTokenHash: input.owner.guestTokenHash }),
    },
  });
  if (!checkout)
    throw new MarketplaceCheckoutError(
      "CHECKOUT_ACCESS_DENIED",
      "Checkout is unavailable.",
    );
  if (checkout.version !== input.operation.expectedVersion)
    throw new MarketplaceCheckoutError(
      "CHECKOUT_VERSION_CONFLICT",
      "Checkout changed. Refresh and try again.",
    );
  if (!EDITABLE_CHECKOUT_STATUSES.includes(checkout.status))
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "Checkout contact and address are immutable at this stage.",
    );
  return checkout;
}

async function updateCheckoutSnapshot(
  input: any,
  kind: "contact" | "address",
  db: Database,
): Promise<any> {
  // The second check closes the race during geocoding; snapshot creation and version
  // change commit together. Payment/reservation transitions cannot interleave here.
  return withSerializableRetry(() =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "publicReference" = ${input.reference} FOR UPDATE`,
        );
        const checkout = await readMutableCheckout(input, tx);
        const snapshotData =
          kind === "contact"
            ? input.contact
            : {
                ...input.address,
                country: "South Africa",
              };
        const snapshot = await table(
          kind === "contact"
            ? "marketplaceCheckoutContactSnapshot"
            : "marketplaceCheckoutAddressSnapshot",
          tx,
        ).create({ data: snapshotData });
        const updated = await table("marketplaceCheckout", tx).update({
          where: {
            id: checkout.id,
            version: input.operation.expectedVersion,
            status: { in: EDITABLE_CHECKOUT_STATUSES },
          },
          data: {
            [kind === "contact" ? "contactSnapshotId" : "addressSnapshotId"]:
              snapshot.id,
            status: "VALIDATING",
            reviewAcceptedAt: null,
            changesAcknowledgedAt: null,
            termsAcknowledgedAt: null,
            acceptedFingerprint: null,
            version: { increment: 1 },
          },
        });
        const freshCheckout = await getMarketplaceCheckoutForOwner(
          input.reference,
          input.owner,
          tx,
        );
        return {
          publicReference: updated.publicReference,
          reference: updated.publicReference,
          version: updated.version,
          status: updated.status,
          checkout: projectPublicCheckout(freshCheckout),
        };
      },
      { isolationLevel: "Serializable" },
    ),
  );
}

export function projectPublicCheckout(checkout: any) {
  if (!checkout) return null;
  const money = (value: any) => new Prisma.Decimal(value ?? 0).toFixed(2);
  // Keep immutable historical snapshots for settlement, but never mix reviews
  // on a customer screen or treat a checkout ID as the tracking reference.
  const current = (row: { reviewVersion?: number }) => row.reviewVersion === checkout.reviewVersion;
  const order = checkout.marketplaceOrder;
  const ownedOrder = checkout.status === "COMPLETED" && order && (checkout.customerUserId
    ? order.customerUserId === checkout.customerUserId
    : !order.customerUserId && checkout.guestAccessTokenHash && order.guestConfirmationHash === checkout.guestAccessTokenHash);
  return {
    reference: checkout.publicReference,
    publicReference: checkout.publicReference,
    status: checkout.status,
    currency: checkout.currency,
    version: checkout.version,
    reviewVersion: checkout.reviewVersion,
    ...(["RESERVED", "PAYMENT_PENDING"].includes(checkout.status)
      ? { paymentWindow: buyerPaymentWindow(checkout) } : {}),
    ...(ownedOrder ? { orderReference: order.publicReference } : {}),
    ...(checkout.contactSnapshot ? { contact: {
      recipientName: checkout.contactSnapshot.recipientName,
      email: checkout.contactSnapshot.email,
      phone: checkout.contactSnapshot.phone,
      preferredContactMethod: checkout.contactSnapshot.preferredContactMethod,
    } } : {}),
    ...(checkout.addressSnapshot ? { deliveryAddress: {
      recipientName: checkout.addressSnapshot.recipientName,
      line1: checkout.addressSnapshot.line1,
      line2: checkout.addressSnapshot.line2,
      suburb: checkout.addressSnapshot.suburb,
      city: checkout.addressSnapshot.city,
      province: checkout.addressSnapshot.province,
      postalCode: checkout.addressSnapshot.postalCode,
      country: checkout.addressSnapshot.country,
      deliveryInstructions: checkout.addressSnapshot.deliveryInstructions,
    } } : {}),
    totals: {
      merchandiseSubtotal: money(checkout.merchandiseSubtotal),
      modifierSubtotal: money(checkout.modifierSubtotal),
      deliveryFeeTotal: money(checkout.deliveryFeeTotal),
      grandTotal: money(checkout.grandTotal),
      ...(checkout.promotionDiscount != null ? { promotionDiscount: money(checkout.promotionDiscount) } : {}),
      digitalRequired: money(checkout.digitalRequired ?? checkout.grandTotal),
      cashRequired: money(checkout.cashRequired),
    },
    changes: (checkout.changes ?? []).filter(current).map((item: any) => ({
      type: item.type,
      lineReference: item.lineReference,
      acknowledgedAt: item.acknowledgedAt,
    })),
    storeGroups: (checkout.storeGroups ?? []).map((group: any) => ({
      storeReference: group.storeId ?? group.storeReference,
      ...(group.store?.name ? { storeName: group.store.name } : {}),
      ...(group.store?.slug ? { storeSlug: group.store.slug } : {}),
      status: group.status,
      fulfilmentMode: group.fulfilmentMode,
      deliveryFee: money(group.deliveryFee),
      paymentPlan: group.paymentPlan ?? null,
      quoteReference: group.deliveryQuoteReference,
      quoteExpiresAt: group.deliveryQuoteExpiresAt,
      lines: (group.lines ?? []).filter(current).map((line: any) => ({
        productReference: line.productReference,
        ...(line.productTitle ? { productTitle: line.productTitle } : {}),
        variantReference: line.variantReference,
        ...(line.variantTitle ? { variantTitle: line.variantTitle } : {}),
        offerReference: line.offerReference,
        quantity: line.quantity,
        baseUnitPrice: money(line.baseUnitPrice),
        modifierUnitTotal: money(line.modifierUnitTotal),
        lineTotal: money(line.lineTotal),
        modifiers: line.modifiers ?? [],
      })),
    })),
  };
}

export async function beginMarketplaceReservation(input: {
  reference: string;
  owner: CheckoutOwner;
  expectedVersion: number;
  operationId: string;
  requestHash: string;
  testApproval?: { approved: true };
}) {
  const checkout = await table("marketplaceCheckout").findFirst({
    where: {
      publicReference: input.reference,
      ...(input.owner.type === "CUSTOMER"
        ? { customerUserId: input.owner.userId }
        : { guestAccessTokenHash: input.owner.guestTokenHash }),
    },
    include: { storeGroups: { include: { lines: true } } },
  });
  if (
    !checkout ||
    !checkout.acceptedFingerprint
  )
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "A current accepted checkout review is required before inventory reservation.",
    );
  return runCheckoutCommand({ checkoutId: checkout.id, operationId: input.operationId, requestHash: input.requestHash, expectedVersion: input.expectedVersion, type: "RESERVE" }, async (boundHash) => {
  await assertAcceptedCheckoutEvidence(checkout.id);
  const snapshots = checkout.storeGroups.flatMap((group: any) =>
    group.lines.filter(
      (line: any) => line.reviewVersion === checkout.reviewVersion,
    ),
  );
  const lines = await Promise.all(
    snapshots.map(async (line: any) => {
      const item = await (prisma as any).catalogInventoryItem.findFirst({
        where: { offer: { publicReference: line.offerReference } },
        include: {
          levels: {
            where: { available: { gte: line.quantity } },
            orderBy: { id: "asc" },
            take: 1,
          },
          offer: true,
        },
      });
      const level = item?.levels[0];
      if (!item || !level)
        throw new MarketplaceCheckoutError(
          "CHECKOUT_REVIEW_REQUIRED",
          "Canonical inventory evidence is unavailable for this checkout line.",
        );
      return {
        lineReference: line.id,
        inventoryLevelId: level.id,
        inventoryItemReference: item.publicReference,
        locationReference: level.locationId,
        quantity: line.quantity,
      };
    }),
  );
  const effectiveApproval = await resolveMarketplaceOperationApproval({
    reference: input.reference,
    owner: input.owner,
    testApproval: input.testApproval,
    consumeControlledSlot: true,
    operationId: input.operationId,
  });
  assertMarketplaceCheckoutProductionReady("RESERVATION", effectiveApproval);
  const reserved = await reserveMarketplaceCheckoutInventory(
    createPrismaMarketplaceReservationRepository(prisma, marketplaceAdmissionContext(effectiveApproval, checkout)),
    {
      checkoutId: checkout.id,
      publicReference: ref("reservation"),
      commercialFingerprint: checkout.acceptedFingerprint,
      lines,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      operationId: input.operationId,
      requestHash: boundHash,
    },
  );
  return { id: reserved.id, status: reserved.status };
  });
}

export async function prepareMarketplacePayment(input: {
  reference: string;
  owner: CheckoutOwner;
  expectedVersion: number;
  operationId: string;
  requestHash: string;
  walletAmount?: string | null;
  channel?: PaymentChannel;
  testApproval?: { approved: true };
}) {
  const channel: PaymentChannel = input.channel ?? "CARD";
  if (channel === "EFT" && !isPaystackEftChannelApproved()) {
    throw new PaymentError("EFT_UNAVAILABLE", "Paystack EFT channel is not enabled on this merchant account.");
  }
  resolveMarketplaceCheckoutProductionComposition();
  const checkout = await table("marketplaceCheckout").findFirst({
    where: {
      publicReference: input.reference,
      ...(input.owner.type === "CUSTOMER"
        ? { customerUserId: input.owner.userId }
        : { guestAccessTokenHash: input.owner.guestTokenHash }),
    },
    include: { contactSnapshot: true },
  });
  if (!checkout) throw new MarketplaceCheckoutError("CHECKOUT_ACCESS_DENIED", "Checkout is unavailable.");
  if (
    !checkout.contactSnapshot?.email
  )
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "Canonical checkout payer contact evidence is required.",
    );
  const repository = createPrismaMarketplacePaymentPreparationRepository();
  const result = await runCheckoutCommand({ checkoutId: checkout.id, operationId: input.operationId, requestHash: input.requestHash, expectedVersion: input.expectedVersion, type: "PREPARE_PAYMENT" }, async () => {
  // Resume unresolved payments without creating another provider attempt if
  // their held quote has since expired.
  if (!await prisma.payment.findUnique({ where: { marketplaceCheckoutId: checkout.id } })) await assertAcceptedCheckoutEvidence(checkout.id);
  const effectiveApproval = await resolveMarketplaceOperationApproval({
    reference: input.reference,
    owner: input.owner,
    testApproval: input.testApproval,
    consumeControlledSlot: true,
    operationId: input.operationId,
  });
  const prepared = await prepareMarketplaceCheckoutPayment(
    repository,
    createPhase10And11MarketplacePaymentOrchestrator(),
    {
      checkoutReference: input.reference,
      payerEmail: checkout.contactSnapshot.email,
      operationId: input.operationId,
      walletAmount: input.walletAmount,
      channel,
      testApproval: effectiveApproval,
    },
  );
  if (prepared.walletSettled) {
    await onVerifiedMarketplacePaymentSucceededInProduction(prepared.paymentId);
  } else if (isLocalFullFlowAllowed()) {
    await settleAndFinalizeLocalDemoPayment({
      paymentId: prepared.paymentId,
      checkoutId: checkout.id,
      operationId: input.operationId,
    });
  }
  return prepared;
  });
  return currentMarketplacePaymentResult(repository, input.reference, result);
}

export async function cancelMarketplaceCheckout(input: {
  reference: string;
  owner: CheckoutOwner;
  operationId: string;
  testApproval?: { approved: true };
}) {
  resolveMarketplaceCheckoutProductionComposition();
  const checkout = await table("marketplaceCheckout").findFirst({
    where: {
      publicReference: input.reference,
      ...(input.owner.type === "CUSTOMER"
        ? { customerUserId: input.owner.userId }
        : { guestAccessTokenHash: input.owner.guestTokenHash }),
    },
    include: { payment: true },
  });
  if (!checkout)
    throw new MarketplaceCheckoutError(
      "CHECKOUT_ACCESS_DENIED",
      "Checkout is unavailable.",
    );
  const repository = createPrismaMarketplaceReservationRepository();
  const reservation = await repository.findActiveReservation(checkout.id);
  const effectiveApproval = await resolveMarketplaceOperationApproval({
    reference: input.reference,
    owner: input.owner,
    testApproval: input.testApproval,
    consumeControlledSlot: false,
  });
  assertMarketplaceCheckoutProductionReady("CANCELLATION", effectiveApproval);
  if (!reservation)
    return Object.freeze({ released: false, status: checkout.status });
  const paymentStatus = checkout.payment?.status ?? null;
  const paymentOutcomeKnown =
    !paymentStatus ||
    ["FAILED", "CANCELLED", "EXPIRED"].includes(paymentStatus);
  const released = await releaseMarketplaceCheckoutReservation(repository, {
    reservation,
    operationId: input.operationId,
    reason: "CHECKOUT_CANCELLED",
    paymentStatus,
    paymentOutcomeKnown,
  });

  return Object.freeze({ released: true, status: released.status });
}

export async function finaliseAuthoritativelyConfirmedMarketplaceCheckout(input: {
  checkoutId: string;
  paymentId: string;
  testApproval?: { approved: true };
}): Promise<never> {
  resolveMarketplaceCheckoutProductionComposition();
  assertMarketplaceCheckoutProductionReady(
    "ORDER_FINALIZATION",
    input.testApproval,
  );
  throw new MarketplaceCheckoutError(
    "CHECKOUT_REVIEW_REQUIRED",
    "Finalization must be entered through the verified Phase 12 payment hook.",
  );
}

function validateContact(contact: {
  recipientName: string;
  email: string;
  phone: string;
}): void {
  if (
    contact.recipientName.trim().length < 2 ||
    contact.recipientName.length > 120 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email) ||
    contact.phone.replace(/\D/g, "").length < 8
  )
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "Contact details are invalid.",
    );
}
function validateAddress(address: {
  recipientName: string;
  line1: string;
  city: string;
  province: string;
  deliveryInstructions?: string;
}): void {
  if (
    !address.recipientName.trim() ||
    !address.line1.trim() ||
    !address.city.trim() ||
    !address.province.trim() ||
    (address.deliveryInstructions?.length ?? 0) > 500
  )
    throw new MarketplaceCheckoutError(
      "CHECKOUT_REVIEW_REQUIRED",
      "Delivery address is invalid.",
    );
}
