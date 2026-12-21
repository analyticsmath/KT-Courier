import { hashPricingInput, pricingInputSnapshot } from "@/lib/pricing/input-hash";
import { isSouthAfricanCountry } from "@/lib/validation/south-african-country";
import { completeStorePickupAddress, resolveStorePickupSuburb, type StorePickupAddressCandidate } from "./store-pickup-selection";
import type { AddressInput } from "@/lib/validation/address";
import type { PricingQuoteRequestInput } from "@/lib/validation/pricing";

type AddressEvidence = {
  line1: string;
  line2: string | null;
  suburb: string | null;
  city: string;
  province: string;
  postalCode: string | null;
  country: string;
  latitude: number;
  longitude: number;
  accessNotes: string | null;
  formattedAddress: string | null;
  placeId: string | null;
};
type QuoteEvidence = { inputHash: string; inputSnapshot: unknown };
type Destination = Omit<StorePickupAddressCandidate, "latitude" | "longitude"> & {
  protectedCoordinates?: unknown;
  deliveryInstructions?: string | null;
};
type Point = Pick<AddressEvidence, "line1" | "city" | "latitude" | "longitude">;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const optionalText = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
function point(value: unknown): Point | null {
  const p = record(value);
  if (!p || typeof p.line1 !== "string" || !p.line1.trim() || typeof p.city !== "string" || !p.city.trim() ||
    typeof p.latitude !== "number" || !Number.isFinite(p.latitude) || Math.abs(p.latitude) > 90 ||
    typeof p.longitude !== "number" || !Number.isFinite(p.longitude) || Math.abs(p.longitude) > 180 ||
    (p.latitude === 0 && p.longitude === 0)) return null;
  return { line1: p.line1, city: p.city, latitude: p.latitude, longitude: p.longitude };
}
function address(value: unknown): AddressEvidence | null {
  const row = record(value), p = point(value);
  if (!row || !p || typeof row.province !== "string" || !row.province.trim() ||
      typeof row.country !== "string" || !isSouthAfricanCountry(row.country)) return null;
  return { ...p, province: row.province, country: row.country, line2: optionalText(row.line2),
    suburb: optionalText(row.suburb), postalCode: optionalText(row.postalCode), accessNotes: optionalText(row.accessNotes),
    formattedAddress: optionalText(row.formattedAddress), placeId: optionalText(row.placeId) };
}
function capture(input: AddressInput) {
  const evidence = address(input);
  if (!evidence) throw new Error("Verified courier address evidence is incomplete.");
  return evidence;
}
export function marketplaceCourierInputSnapshot(input: PricingQuoteRequestInput) {
  return { ...pricingInputSnapshot(input), marketplaceAddressEvidence: {
    version: 1, pickup: capture(input.pickupAddress), dropoff: capture(input.dropoffAddress),
  } };
}
function samePoint(a: Point, b: Point) {
  return a.line1 === b.line1 && a.city === b.city &&
    Math.abs(a.latitude - b.latitude) <= 0.0000001 && Math.abs(a.longitude - b.longitude) <= 0.0000001;
}
/** Use the same marker tolerance as the original provider verification for
 * historical quotes without a saved full address. Never dispatch to a new
 * default address or substitute its coordinates for the quoted route. */
function nearSavedMarker(p: Point, candidate: StorePickupAddressCandidate) {
  const lat = Number(candidate.latitude), lng = Number(candidate.longitude);
  const rad = Math.PI / 180;
  const h = Math.sin((lat - p.latitude) * rad / 2) ** 2 +
    Math.cos(lat * rad) * Math.cos(p.latitude * rad) * Math.sin((lng - p.longitude) * rad / 2) ** 2;
  return Number.isFinite(h) && 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h))) <= 300;
}
export function resolveMarketplaceCourierAddresses(
  quote: QuoteEvidence,
  storeId: string,
  candidates: readonly (StorePickupAddressCandidate | null | undefined)[],
  destination: Destination,
): { pickup: AddressEvidence; dropoff: AddressEvidence } | null {
  const snapshot = record(quote.inputSnapshot);
  if (!snapshot || hashPricingInput(snapshot) !== quote.inputHash) return null;
  const quotedPickup = point(snapshot.pickup), quotedDropoff = point(snapshot.dropoff);
  if (!quotedPickup || !quotedDropoff) return null;
  const legacyDestination = record(destination.protectedCoordinates);
  const destinationPoint = point({ line1: destination.line1, city: destination.city,
    latitude: legacyDestination?.latitude ?? legacyDestination?.lat,
    longitude: legacyDestination?.longitude ?? legacyDestination?.lng ?? legacyDestination?.lon });
  if (!destinationPoint || !samePoint(quotedDropoff, destinationPoint)) return null;
  if ("marketplaceAddressEvidence" in snapshot) {
    const evidence = record(snapshot.marketplaceAddressEvidence);
    const pickup = address(evidence?.pickup), dropoff = address(evidence?.dropoff);
    if (evidence?.version !== 1 || !pickup || !dropoff || !samePoint(pickup, quotedPickup) || !samePoint(dropoff, quotedDropoff)) return null;
    return { pickup, dropoff };
  }
  // Historical quotes have only street, city and verified coordinates. Recover
  // missing fields only from a unique, still-owned matching collection record.
  const matches = candidates.filter((candidate): candidate is StorePickupAddressCandidate =>
    Boolean(candidate && candidate.storeId === storeId && candidate.type === "PICKUP" &&
      completeStorePickupAddress(candidate) && candidate.line1 === quotedPickup.line1 &&
      candidate.city === quotedPickup.city && nearSavedMarker(quotedPickup, candidate)));
  const unique = [...new Map(matches.map(candidate => [candidate.id ?? candidate, candidate])).values()];
  if (unique.length !== 1) return null;
  const pickup = address({ ...unique[0], ...quotedPickup, suburb: resolveStorePickupSuburb(unique[0]) });
  const dropoff = address({ ...destination, ...quotedDropoff, accessNotes: destination.deliveryInstructions });
  return pickup && dropoff ? { pickup, dropoff } : null;
}

/** Checkout must not charge a stale quote when the merchant changes its
 * configured pickup. Paid fulfilment intentionally uses the frozen evidence
 * instead, so later changes do not rewrite an already accepted route. */
export function hasFrozenMarketplaceAddresses(quote: { inputSnapshot?: unknown }): boolean {
  const snapshot = record(quote.inputSnapshot);
  return Boolean(snapshot && "marketplaceAddressEvidence" in snapshot);
}
export function currentPickupMatchesFrozenAddress(pickup: StorePickupAddressCandidate | null, frozen: AddressEvidence): boolean {
  return Boolean(pickup && completeStorePickupAddress(pickup) &&
    pickup.line1 === frozen.line1 && optionalText(pickup.line2) === frozen.line2 &&
    resolveStorePickupSuburb(pickup) === frozen.suburb && pickup.city === frozen.city &&
    pickup.province === frozen.province && optionalText(pickup.postalCode) === frozen.postalCode &&
    optionalText(pickup.placeId) === frozen.placeId && nearSavedMarker(frozen, pickup));
}
