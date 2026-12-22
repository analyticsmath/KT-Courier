import { isSouthAfricanCountry } from "@/lib/validation/south-african-country";
import {
  resolveStorePickupSuburb,
  hasValidStorePickupMapMarker,
  usesLegacyLine2Suburb,
  type StorePickupAddressCandidate,
} from "@/lib/marketplace-checkout/store-pickup-selection";

export type StoreCollectionEvidenceSummary = Readonly<{
  checkoutPickupConfigured: boolean;
  missing: readonly string[];
  resolvedSuburb: string | null;
  usesLegacyLine2Suburb: boolean;
}>;

/** Evidence only: this does not establish delivery coverage or a buyer route. */
export function describeStoreCollectionEvidence(
  pickup: StorePickupAddressCandidate | null | undefined,
): StoreCollectionEvidenceSummary {
  if (!pickup) {
    return {
      checkoutPickupConfigured: false,
      missing: ["Saved collection address missing"],
      resolvedSuburb: null,
      usesLegacyLine2Suburb: false,
    };
  }
  const missing: string[] = [];
  const resolvedSuburb = resolveStorePickupSuburb(pickup);
  if ((pickup.line1?.trim().length ?? 0) < 3) missing.push("Street address missing");
  if ((resolvedSuburb?.length ?? 0) < 2) missing.push("Suburb / area missing");
  if ((pickup.city?.trim().length ?? 0) < 2) missing.push("City missing");
  if ((pickup.province?.trim().length ?? 0) < 2) missing.push("Province missing");
  if (!isSouthAfricanCountry(pickup.country)) missing.push("Country not supported");
  if (!/^\d{4}$/.test(pickup.postalCode?.trim() ?? "")) missing.push("Postal code missing");
  if (!hasValidStorePickupMapMarker(pickup)) missing.push("Map coordinates missing");
  return {
    checkoutPickupConfigured: missing.length === 0,
    missing,
    resolvedSuburb,
    usesLegacyLine2Suburb: usesLegacyLine2Suburb(pickup),
  };
}
