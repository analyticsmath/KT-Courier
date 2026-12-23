import { PricingError } from "@/lib/pricing/errors";
/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 20 delegates are intentionally dynamic until Prisma generation is permitted. */
import { PricingQuoteOwnerType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import type { MarketplaceDeliveryQuoteInput, MarketplaceDeliveryQuoteResult, Phase6MarketplaceQuoteAuthority, Phase6MarketplaceQuoteEvidence } from "@/lib/marketplace-checkout/marketplace-delivery-quote.service";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { createMarketplaceMatrixQuote } from "./matrix-quote.service";
import { selectStorePickupAddress, resolveStorePickupSuburb } from "./store-pickup-selection";
import { resolveVerifiedStorePickupCoordinates } from "./verified-store-pickup-coordinates";

type Coordinates = Readonly<{ latitude: number; longitude: number }>;
type Phase6Request = Readonly<{
  owner: { ownerType: PricingQuoteOwnerType; ownerId: string; storeId: string };
  quoteInput: any;
  serviceAreaReference: string;
  courierServiceKey?: string;
}>;

function coordinates(value: unknown): Coordinates | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const latitude = record.latitude ?? record.lat;
  const longitude = record.longitude ?? record.lng ?? record.lon;
  return typeof latitude === "number" && Number.isFinite(latitude) && typeof longitude === "number" && Number.isFinite(longitude)
    ? { latitude, longitude }
    : null;
}

/**
 * Binds persisted checkout/address/store evidence to the Phase 6 pricing
 * service. It does not derive zones, fees or routes itself.
 */
export function createPhase6MarketplaceQuoteAuthority(database: any = prisma): Phase6MarketplaceQuoteAuthority {
  return Object.freeze({
    async resolveEvidence(input: MarketplaceDeliveryQuoteInput): Promise<Phase6MarketplaceQuoteEvidence | null> {
      if (input.fulfilmentMode === "STORE_PICKUP") return null;
      const checkout = await database.marketplaceCheckout.findUnique({
        where: { publicReference: input.checkoutReference },
        include: {
          addressSnapshot: true,
          storeGroups: {
            where: { storeId: input.storeReference },
            include: { store: { include: { defaultPickupAddress: true, savedAddresses: true } } },
          },
        },
      });
      const group = checkout?.storeGroups?.[0];
      const pickup = group?.store
        ? selectStorePickupAddress(
            group.store.id,
            group.store.defaultPickupAddress,
            group.store.savedAddresses,
          )
        : null;
      const destination = checkout?.addressSnapshot;
      if (!checkout || !group || group.store.status !== "ACTIVE" || !destination) return null;
      if (!pickup?.line1 || !pickup.city || !pickup.province) {
        throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "This store has not configured a complete collection address, including suburb, postal code and a confirmed map location. Please contact support or choose another store.", "STORE_PICKUP_INCOMPLETE");
      }
      // Even previously saved merchant coordinates are not a trusted location
      // authority. Provider verification binds the selected Place ID and map
      // marker to the complete saved pickup address.
      const pickupCoordinates = await resolveVerifiedStorePickupCoordinates(pickup);
      const destinationCoordinates = coordinates(destination?.protectedCoordinates);
      const serviceAreaReference = input.serviceAreaReference ?? destination?.serviceAreaReference;
      if (!pickupCoordinates) {
        throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "This store's collection address could not be verified. Please contact support or choose another store.", "STORE_PICKUP_UNVERIFIED");
      }
      if (!destinationCoordinates || !serviceAreaReference) return null;
      if (destination.serviceAreaReference && input.serviceAreaReference && destination.serviceAreaReference !== input.serviceAreaReference) return null;
      const priorQuote = !input.courierServiceKey && group.deliveryQuoteReference ? await database.pricingQuote.findUnique({ where: { id: group.deliveryQuoteReference }, select: { storeId: true, calculationVersion: true, ruleSnapshot: true } }) : null;
      const priorRules = priorQuote?.ruleSnapshot as { serviceKey?: string; checkoutReference?: string } | null;
      const priorServiceKey = priorQuote?.storeId === group.storeId && priorQuote.calculationVersion === "marketplace-courier-tariff-v1" && priorRules?.checkoutReference === input.checkoutReference ? priorRules.serviceKey : undefined;
      const pickupLocationReference = input.pickupLocationReference || `loc_${input.storeReference}`;
      const phase6Request: Phase6Request = Object.freeze({
        owner: {
          ownerType: PricingQuoteOwnerType.STORE,
          ownerId: group.store.ownerUserId ?? group.store.id,
          storeId: group.store.id,
        },
        quoteInput: Object.freeze({
          deliveryType: "PARCEL_DOCUMENT",
          pickupAddress: { line1: pickup.line1, line2: pickup.line2 ?? undefined, suburb: resolveStorePickupSuburb(pickup) ?? undefined, accessNotes: pickup.accessNotes ?? undefined, formattedAddress: pickup.formattedAddress ?? undefined, placeId: pickup.placeId ?? undefined, city: pickup.city ?? undefined, province: pickup.province ?? undefined, postalCode: pickup.postalCode ?? undefined, country: pickup.country || "South Africa", latitude: pickupCoordinates.latitude, longitude: pickupCoordinates.longitude },
          dropoffAddress: { line1: destination.line1, line2: destination.line2 ?? undefined, suburb: destination.suburb ?? undefined, accessNotes: destination.deliveryInstructions ?? undefined, city: destination.city, province: destination.province, postalCode: destination.postalCode ?? undefined, country: destination.country || "South Africa", latitude: destinationCoordinates.latitude, longitude: destinationCoordinates.longitude },
        }),
        serviceAreaReference,
        courierServiceKey: input.courierServiceKey ?? priorServiceKey,
      }) as any;
      return Object.freeze({
        checkoutReference: input.checkoutReference,
        storeReference: input.storeReference,
        pickupLocationReference,
        serviceAreaReference,
        fulfilmentMode: input.fulfilmentMode,
        phase6Request,
      }) as any;
    },
    async quote(evidence: Phase6MarketplaceQuoteEvidence): Promise<MarketplaceDeliveryQuoteResult | null> {
      const request = evidence.phase6Request as Phase6Request | undefined;
      if (!request || request.serviceAreaReference !== evidence.serviceAreaReference) return null;
      const quote = await createMarketplaceMatrixQuote(request.owner, request.quoteInput, evidence.serviceAreaReference, evidence.checkoutReference, request.courierServiceKey).catch(error => {
        if (error instanceof PricingError) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", error.message);
        throw error;
      });
      return Object.freeze({
        fee: quote.total,
        currency: "ZAR",
        publicReference: quote.id,
        version: quote.quoteVersion,
        expiresAt: quote.expiresAt,
        serviceabilityReference: evidence.serviceAreaReference,
        serviceLevel: quote.serviceLevel,
      });
    },
  });
}

export function phase6EvidenceRequired(): never {
  throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Canonical Phase 6 pickup, destination or serviceability evidence is unavailable.");
}
