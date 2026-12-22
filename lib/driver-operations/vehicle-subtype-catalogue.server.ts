import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { DEFAULT_VEHICLE_SUBTYPE_CATALOGUE, parseVehicleSubtypeCatalogue, VEHICLE_SUBTYPE_CATALOGUE_KEY, type VehicleSubtypeOption } from "./vehicle-subtypes";

export async function getVehicleSubtypeCatalogue(db: Pick<Prisma.TransactionClient, "systemSetting"> = prisma): Promise<readonly VehicleSubtypeOption[]> {
  const row = await db.systemSetting.findUnique({ where: { key: VEHICLE_SUBTYPE_CATALOGUE_KEY }, select: { value: true } });
  // The absent-row default supports rolling releases; an invalid stored policy
  // must never silently reopen retired categories.
  return row ? parseVehicleSubtypeCatalogue(row.value) ?? [] : DEFAULT_VEHICLE_SUBTYPE_CATALOGUE;
}
