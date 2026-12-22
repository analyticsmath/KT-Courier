import { describe, expect, it } from "vitest";
import { DEFAULT_VEHICLE_SUBTYPE_CATALOGUE, parseVehicleSubtypeCatalogue, canRegisterVehicleSubtype, VEHICLE_SUBTYPE_CATALOGUE_KEY } from "@/lib/driver-operations/vehicle-subtypes";
import { validateSettingValue } from "@/lib/validation/admin-settings";
import { SystemSettingType, VehicleType } from "@/types/db";

describe("governed vehicle categories", () => {
  it("allows label edits and retires categories without remapping dispatch classes", () => {
    const edited = DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.map(row => row.code === "SCOOTER" ? { ...row, label: "City scooter", enabled: false } : row);
    const result = validateSettingValue(SystemSettingType.JSON, edited, VEHICLE_SUBTYPE_CATALOGUE_KEY);
    expect(result.ok).toBe(true);
    const catalogue = parseVehicleSubtypeCatalogue(edited)!;
    expect(catalogue.find(row => row.code === "SCOOTER")?.label).toBe("City scooter");
    expect(canRegisterVehicleSubtype(catalogue, VehicleType.MOTORBIKE, "SCOOTER")).toBe(false);
    expect(canRegisterVehicleSubtype(catalogue, VehicleType.MOTORBIKE, "MOTORCYCLE")).toBe(true);
    expect(canRegisterVehicleSubtype(catalogue, VehicleType.MOTORBIKE)).toBe(false);
  });
  it("rejects forged dispatch classes, missing, duplicate, malformed and unknown categories", () => {
    expect(parseVehicleSubtypeCatalogue(DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.slice(1))).toBeNull();
    expect(parseVehicleSubtypeCatalogue(DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.map(row => row.code === "SCOOTER" ? { ...row, dispatchType: VehicleType.TRUCK } : row))).toBeNull();
    expect(parseVehicleSubtypeCatalogue(DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.map(row => row.code === "SCOOTER" ? { ...row, code: "MOTORCYCLE" } : row))).toBeNull();
    expect(parseVehicleSubtypeCatalogue(DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.map(row => row.code === "SCOOTER" ? { ...row, enabled: "true" } : row))).toBeNull();
    expect(parseVehicleSubtypeCatalogue(DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.map(row => row.code === "SCOOTER" ? { ...row, label: "Motorcycle" } : row))).toBeNull();
  });
});
