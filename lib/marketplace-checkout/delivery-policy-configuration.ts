import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PlatformError } from "@/lib/client-platform/contracts";
import { MarketplaceDeliveryMatrixSchema, DeliveryPolicyVersionSchema, type DeliveryPolicyVersion } from "./delivery-policy";

const prefix = "production_marketplace_delivery_matrix_v";
export const DeliveryMatrixDraftSchema = MarketplaceDeliveryMatrixSchema.safeExtend({ action: z.literal("SAVE_AND_ACTIVATE").optional(), expectedVersion: z.number().int().nonnegative(), reason: z.string().trim().min(10).max(500) });
export const DeliveryMatrixActionSchema = z.object({ version: z.number().int().positive(), expectedUpdatedAt: z.iso.datetime(), action: z.enum(["APPROVE", "APPROVE_AND_ACTIVATE", "ACTIVATE", "RETIRE"]), reason: z.string().trim().min(10).max(500) }).strict();

// At checkout the scope dimensions determine priority. Equal scopes with
// intersecting half-open distance bands have no deterministic winner.
function validateTariffWindow(matrix: Pick<DeliveryPolicyVersion, "rules" | "effectiveTo">) {
  if (matrix.effectiveTo && Date.parse(matrix.effectiveTo) <= Date.now()) {
    throw new PlatformError("TARIFF_PERIOD_ENDED", "This tariff has expired. Save a new version with current dates.", 409);
  }
  const lastByScope = new Map<string, DeliveryPolicyVersion["rules"][number]>();
  for (const rule of [...matrix.rules].sort((a, b) => a.minDistanceKm - b.minDistanceKm)) {
    const scope = JSON.stringify([rule.sizeClass, rule.province, rule.regionId, rule.storeId]);
    const prior = lastByScope.get(scope);
    if (prior && prior.maxDistanceKm > rule.minDistanceKm) {
      throw new PlatformError("TARIFF_OVERLAP", "Distance bands for " + prior.key + " and " + rule.key +
        " overlap. Set the next band to start at or after " + prior.maxDistanceKm + " km.", 422);
    }
    lastByScope.set(scope, rule);
  }
}

export async function listDeliveryMatrices(db: Pick<Prisma.TransactionClient, "systemSetting"> = prisma) {
  const rows = await db.systemSetting.findMany({ where: { key: { startsWith: prefix } }, orderBy: { createdAt: "desc" } });
  return rows.map((r) => ({ ...DeliveryPolicyVersionSchema.parse(r.value), updatedAt: r.updatedAt.toISOString() }));
}
export async function saveDeliveryMatrix(actorId: string, input: z.infer<typeof DeliveryMatrixDraftSchema>) {
  const data = DeliveryMatrixDraftSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`;
    const publish = data.action === "SAVE_AND_ACTIVATE";
    if (publish && !await isActiveSuperAdmin(tx, actorId)) {
      throw new PlatformError("SUPER_ADMIN_REQUIRED", "Only a Super Admin can sign and activate a new tariff directly.", 403);
    }
    validateTariffWindow(data);
    const rows = await tx.systemSetting.findMany({ where: { key: { startsWith: prefix } } });
    const latest = Math.max(0, ...rows.map((r) => Number((r.value as { version?: number }).version ?? 0)));
    if (latest !== data.expectedVersion) throw new PlatformError("VERSION_CONFLICT", "Marketplace matrix changed. Refresh before saving.", 409);
    const { expectedVersion, reason, effectiveFrom, effectiveTo, rules } = data;
    const value = DeliveryPolicyVersionSchema.parse({
      effectiveFrom, effectiveTo, rules, version: expectedVersion + 1, createdByUserId: actorId,
      ...(publish ? { status: "ACTIVE", approvedByUserId: actorId, approvedAt: new Date().toISOString(), ownerApproved: true }
        : { status: "DRAFT", approvedByUserId: null, approvedAt: null }),
    });
    const row = await tx.systemSetting.create({ data: { key: prefix + value.version, label: "Marketplace delivery matrix", type: "JSON", value: value as unknown as Prisma.InputJsonValue } });
    await tx.adminActivityLog.create({ data: { actorUserId: actorId, action: "CREATE", entityType: "MarketplaceDeliveryMatrix", entityId: row.id, message: reason, metadata: { version: value.version, status: value.status, ownerApproved: publish, ruleCount: rules.length } } });
    return value;
  });
}
export async function actOnDeliveryMatrix(actorId: string, input: z.infer<typeof DeliveryMatrixActionSchema>) {
  const data = DeliveryMatrixActionSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`;
    const row = await tx.systemSetting.findUnique({ where: { key: prefix + data.version } });
    if (!row || row.updatedAt.toISOString() !== data.expectedUpdatedAt) throw new PlatformError("VERSION_CONFLICT", "Matrix changed. Refresh before reviewing.", 409);
    const prior = DeliveryPolicyVersionSchema.parse(row.value);
    if (data.action !== "RETIRE") validateTariffWindow(prior);
    const next = { ...prior };
    const publish = data.action === "APPROVE_AND_ACTIVATE";
    if (data.action === "APPROVE" || publish) {
      const own = prior.createdByUserId === actorId;
      if (prior.status !== "DRAFT" || ((own || publish) && !await isActiveSuperAdmin(tx, actorId))) throw new PlatformError("INDEPENDENT_REVIEW_REQUIRED", "A different authorized administrator must review this draft.", 403);
      if (own) next.ownerApproved = true;
      next.status = publish ? "ACTIVE" : "APPROVED"; next.approvedByUserId = actorId; next.approvedAt = new Date().toISOString();
    } else if (data.action === "ACTIVATE") {
      if (prior.status !== "APPROVED" || !hasPolicyApproval(prior.createdByUserId, prior.approvedByUserId, prior.ownerApproved) || !prior.approvedAt) throw new PlatformError("APPROVAL_REQUIRED", "Approve this version before activation.", 409);
      next.status = "ACTIVE";
    } else { next.status = "RETIRED"; }
    await tx.systemSetting.update({ where: { id: row.id, updatedAt: row.updatedAt }, data: { value: next as unknown as Prisma.InputJsonValue } });
    await tx.adminActivityLog.create({ data: { actorUserId: actorId, action: "UPDATE", entityType: "MarketplaceDeliveryMatrix", entityId: row.id, message: data.reason, metadata: { ownerApproved: next.ownerApproved === true, version: prior.version, beforeStatus: prior.status, afterStatus: next.status } } });
    return next;
  });
}
