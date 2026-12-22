import { createHash } from "node:crypto";
import { hasValidStorePickupMapMarker, resolveStorePickupSuburb, type StorePickupAddressCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";

/** Canonical checkout evidence fingerprint shared by both preflight and review.
 * Return null for invalid or non-store-owned collection markers.
 */
export function computeStorePickupFingerprint(pickup: StorePickupAddressCandidate | null): string | null {
  if (!pickup?.id || !pickup.storeId || pickup.type !== "PICKUP" || !hasValidStorePickupMapMarker(pickup)) return null;
  const normalize = (value: string | null | undefined) =>
    (value ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-ZA");
  return createHash("sha256").update(JSON.stringify({
    storeId: pickup.storeId, addressId: pickup.id,
    street: normalize(pickup.line1), suburb: normalize(resolveStorePickupSuburb(pickup)),
    city: normalize(pickup.city), province: normalize(pickup.province),
    postcode: normalize(pickup.postalCode), country: normalize(pickup.country),
    lat: Number(pickup.latitude).toFixed(7), lng: Number(pickup.longitude).toFixed(7), placeId: normalize(pickup.placeId),
  })).digest("hex");
}
