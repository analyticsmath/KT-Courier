import { completeStorePickupAddress, type StorePickupCoordinate } from "@/lib/marketplace-checkout/store-pickup-selection";

/** Only an explicitly saved, complete collection point may be described as
 * configured in the vendor dashboard. Business registration addresses are not
 * courier pickup authority. Coverage and checkout are checked separately.
 */
export type MerchantSavedPickup = Readonly<{
  line1?: string | null;
  line2?: string | null;
  suburb?: string | null;
  city?: string | null;
  province?: string | null;
  country?: string | null;
  postalCode?: string | null;
  latitude?: StorePickupCoordinate;
  longitude?: StorePickupCoordinate;
}>;

export function isMerchantPickupEvidenceComplete(pickup: MerchantSavedPickup | null | undefined): boolean {
  return completeStorePickupAddress(pickup);
}
