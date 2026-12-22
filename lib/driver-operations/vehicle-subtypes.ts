import { VehicleType } from "@/types/db";

/** The exact customer-requested vehicle categories, independent of legacy dispatch classes. */
export const VEHICLE_SUBTYPES = [
  "MOTORCYCLE", "SCOOTER", "SEDAN", "HATCHBACK", "BAKKIE",
  "PANEL_VAN", "VAN", "TRUCK", "OTHER",
] as const;
export type VehicleSubtype = (typeof VEHICLE_SUBTYPES)[number];
export const VEHICLE_TYPE_FOR_SUBTYPE: Record<VehicleSubtype, VehicleType> = {
  MOTORCYCLE: VehicleType.MOTORBIKE,
  SCOOTER: VehicleType.MOTORBIKE,
  SEDAN: VehicleType.CAR,
  HATCHBACK: VehicleType.CAR,
  BAKKIE: VehicleType.VAN,
  PANEL_VAN: VehicleType.VAN,
  VAN: VehicleType.VAN,
  TRUCK: VehicleType.TRUCK,
  OTHER: VehicleType.OTHER,
};
export const VEHICLE_SUBTYPE_LABELS: Record<VehicleSubtype, string> = {
  MOTORCYCLE: "Motorcycle", SCOOTER: "Scooter", SEDAN: "Sedan",
  HATCHBACK: "Hatchback", BAKKIE: "Bakkie", PANEL_VAN: "Panel van",
  VAN: "Van", TRUCK: "Truck", OTHER: "Other",
};

export const VEHICLE_SUBTYPE_CATALOGUE_KEY = "driver.vehicle_subtypes";
export type VehicleSubtypeOption = Readonly<{ code: VehicleSubtype; label: string; enabled: boolean; dispatchType: VehicleType }>;

export const DEFAULT_VEHICLE_SUBTYPE_CATALOGUE: readonly VehicleSubtypeOption[] = VEHICLE_SUBTYPES.map(code => ({
  code, label: VEHICLE_SUBTYPE_LABELS[code], enabled: true, dispatchType: VEHICLE_TYPE_FOR_SUBTYPE[code],
}));

/** The dispatch class and stable ID cannot be changed by a label edit. Retired
 * entries stay in the catalogue so historical vehicles remain interpretable. */
export function parseVehicleSubtypeCatalogue(value: unknown): VehicleSubtypeOption[] | null {
  if (!Array.isArray(value) || value.length !== VEHICLE_SUBTYPES.length) return null;
  const entries: VehicleSubtypeOption[] = [];
  for (const code of VEHICLE_SUBTYPES) {
    const matches = value.filter(row => row && typeof row === "object" && row.code === code);
    if (matches.length !== 1) return null;
    const { label, enabled, dispatchType } = matches[0];
    if (typeof label !== "string" || label.trim().length < 1 || label.trim().length > 60 || typeof enabled !== "boolean" || dispatchType !== VEHICLE_TYPE_FOR_SUBTYPE[code]) return null;
    entries.push({ code, label: label.trim(), enabled, dispatchType });
  }
  if (new Set(entries.map(row => row.label.toLowerCase())).size !== entries.length) return null;
  return entries;
}

export function canRegisterVehicleSubtype(catalogue: readonly VehicleSubtypeOption[], vehicleType: VehicleType, subtype?: VehicleSubtype): boolean {
  if (subtype) return catalogue.some(row => row.code === subtype && row.dispatchType === vehicleType && row.enabled);
  // Legacy callers that only know dispatch classes must not use that omission
  // to evade a subtype retirement. Existing vehicles and exact replays are unaffected.
  const compatible = catalogue.filter(row => row.dispatchType === vehicleType);
  return compatible.length > 0 && compatible.every(row => row.enabled);
}
