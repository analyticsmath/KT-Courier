import {
  PARCEL_DIGITAL_PROFILE,
  MARKETPLACE_DIGITAL_PROFILE,
  digitalProfileDefinition,
  isScopedDigitalProfile,
} from "@/services/release-authority/src/launch-profiles.mjs";
import type { EnvironmentRecord } from "@/lib/runtime/commerce-switch";

export type CommercialLaunchProfile = "CORE_PLATFORM" | "PARCEL_DIGITAL_V1" | "MARKETPLACE_DIGITAL_V1" | "INVALID";
export type CommercialOperation =
  | "PARCEL_DIGITAL_BOOKING"
  | "PARCEL_CARD_CHECKOUT"
  | "PARCEL_WALLET_CHECKOUT"
  | "FUNDED_LIABILITY_RECOVERY"
  | "MARKETPLACE_CHECKOUT"
  | "ADVERTISING_CHECKOUT"
  | "COD"
  | "PARCEL_EFT_CHECKOUT";

/** A configured profile only narrows admission; it never grants permission to trade. */
export function resolveCommercialLaunchProfile(
  source: EnvironmentRecord = process.env,
): CommercialLaunchProfile {
  const value = (source.KT_COMMERCIAL_LAUNCH_PROFILE ?? "").trim();
  if (value === PARCEL_DIGITAL_PROFILE || value === MARKETPLACE_DIGITAL_PROFILE) return value;
  if (!value || value === "CORE_PLATFORM" || value === "CORE_LAUNCH_V1" || value === "GOVERNED_EXPANDED_SCOPE_V1") {
    return "CORE_PLATFORM";
  }
  return "INVALID";
}

export function isCommercialOperationIncluded(
  operation: CommercialOperation,
  source: EnvironmentRecord = process.env,
): boolean {
  // Booking does not authorize any particular payment channel. Each funding operation
  // remains separately scoped and verified at payment preparation.
  if (operation === "PARCEL_DIGITAL_BOOKING") {
    return (["PARCEL_CARD_CHECKOUT", "PARCEL_WALLET_CHECKOUT", "PARCEL_EFT_CHECKOUT"] as const)
      .some(channel => isCommercialOperationIncluded(channel, source));
  }
  // Existing funded obligations are recovered by their own verified financial
  // authorities, even while fresh checkout is paused, revoked or reconfigured.
  if (operation === "FUNDED_LIABILITY_RECOVERY") return true;
  const profile = resolveCommercialLaunchProfile(source);
  if (profile === "INVALID") return false;
  return profile === "CORE_PLATFORM" ||
    (isScopedDigitalProfile(profile) && (digitalProfileDefinition(profile).allowedOperations as readonly string[]).includes(operation));
}

export function commercialLaunchScopeLabel(mode: string): string {
  switch (mode) {
    case "PARCEL_DIGITAL_V1": return "Parcel delivery: card and wallet";
    case "MARKETPLACE_DIGITAL_V1": return "Parcel and marketplace: card and wallet";
    case "CORE_LAUNCH_V1": return "Core parcel and marketplace services";
    case "FULL_COMMERCIAL_SCOPE": return "Full commercial platform";
    default: return "Custom reviewed commercial scope";
  }
}
