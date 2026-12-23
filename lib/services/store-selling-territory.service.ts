import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PROVINCES, PlatformError } from "@/lib/client-platform/contracts";
import { storeAccess } from "@/lib/client-platform/store-access";

export const StoreTerritoryInput = z.object({
  scope: z.enum(["NATIONWIDE", "PROVINCES", "ZONES"]),
  provinces: z.array(z.enum(PROVINCES)).max(9),
  zoneIds: z.array(z.string().min(1).max(100)).max(100),
  expectedUpdatedAt: z.iso.datetime().nullable(),
}).strict().superRefine((value, ctx) => {
  for (const [key, items] of [["provinces", value.provinces], ["zoneIds", value.zoneIds]] as const) {
    if (new Set(items).size !== items.length) ctx.addIssue({ code: "custom", path: [key], message: "Choose each area only once." });
  }
  if (value.scope === "PROVINCES" && !value.provinces.length) ctx.addIssue({ code: "custom", path: ["provinces"], message: "Select at least one province." });
  if (value.scope === "ZONES" && !value.zoneIds.length) ctx.addIssue({ code: "custom", path: ["zoneIds"], message: "Select at least one delivery region." });
  if ((value.scope !== "PROVINCES" && value.provinces.length) || (value.scope !== "ZONES" && value.zoneIds.length)) ctx.addIssue({ code: "custom", message: "Only select areas for your chosen scope." });
});
const list = (input: unknown): string[] => Array.isArray(input) && input.every(x => typeof x === "string") ? input : [];
async function ownerStore(userId: string, explicitStoreId?: string | null) {
  const access = await storeAccess(userId, "settings", explicitStoreId);
  if (!access.owner) throw new PlatformError("STORE_ACCESS_DENIED", "Only the store owner may change selling territory.", 403);
  return access.store.id;
}
export async function readStoreTerritory(userId: string, explicitStoreId?: string | null) {
  const storeId = await ownerStore(userId, explicitStoreId);
  const [row, zones] = await Promise.all([
    prisma.storeSellingTerritory.findUnique({ where: { storeId } }),
    prisma.deliveryRegion.findMany({ where: { active: true, pricingEnabled: true }, select: { id: true, name: true, province: true }, orderBy: [{ province: "asc" }, { name: "asc" }, { id: "asc" }], take: 500 }),
  ]);
  return { scope: row?.scope ?? "NATIONWIDE", provinces: list(row?.provinces), zoneIds: list(row?.zoneIds), expectedUpdatedAt: row?.updatedAt.toISOString() ?? null, zones };
}
export async function updateStoreTerritory(userId: string, input: unknown, explicitStoreId?: string | null) {
  const value = StoreTerritoryInput.parse(input);
  const storeId = await ownerStore(userId, explicitStoreId);
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
    const store = await tx.store.findUnique({ where: { id: storeId }, select: { ownerUserId: true, status: true } });
    if (!store || store.ownerUserId !== userId || ["SUSPENDED", "DISABLED"].includes(store.status)) throw new PlatformError("STORE_ACCESS_DENIED", "The store cannot change its selling area.", 403);
    const prior = await tx.storeSellingTerritory.findUnique({ where: { storeId } });
    if ((prior?.updatedAt.toISOString() ?? null) !== value.expectedUpdatedAt) throw new PlatformError("STORE_TERRITORY_CONFLICT", "Selling territory changed. Reload before saving.", 409);
    if (value.scope === "ZONES" && await tx.deliveryRegion.count({ where: { id: { in: value.zoneIds }, active: true, pricingEnabled: true } }) !== value.zoneIds.length) throw new PlatformError("STORE_TERRITORY_ZONE_INVALID", "One or more selected regions are no longer active.", 422);
    const data = { scope: value.scope, provinces: value.provinces, zoneIds: value.zoneIds, updatedById: userId };
    const row = await tx.storeSellingTerritory.upsert({ where: { storeId }, create: { storeId, ...data }, update: data });
    await tx.adminActivityLog.create({ data: { actorUserId: userId, action: "UPDATE", entityType: "StoreSellingTerritory", entityId: storeId, message: "Seller selling territory updated", metadata: { before: prior ? { scope: prior.scope, provinces: list(prior.provinces), zoneIds: list(prior.zoneIds), effectiveAt: prior.updatedAt.toISOString() } : { scope: "NATIONWIDE" }, after: { scope: row.scope, provinces: value.provinces, zoneIds: value.zoneIds, effectiveAt: row.updatedAt.toISOString() } } } });
    return { scope: row.scope, provinces: value.provinces, zoneIds: value.zoneIds, expectedUpdatedAt: row.updatedAt.toISOString() };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
