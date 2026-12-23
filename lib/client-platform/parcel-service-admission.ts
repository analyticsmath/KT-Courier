import type { Prisma } from "@prisma/client";
import { PricingError } from "@/lib/pricing/errors";

const stale = () => new PricingError(
  "DELIVERY_SERVICE_CHANGED",
  "The quoted delivery service has changed. Request a new quote before booking.",
  409,
);

/** Applies to new orders only. A service replacement retires its previous
 * definition. The original quote is still the sole authority for the price. */
export async function assertParcelServiceAtBooking(
  tx: Prisma.TransactionClient,
  quote: { calculationVersion: string; ruleSnapshot: Prisma.JsonValue },
) {
  const rules = quote.ruleSnapshot as {
    serviceKey?: string; configurationId?: string; version?: number; businessModuleId?: string | null;
  } | null;
  if (quote.calculationVersion === "client-delivery-v1") {
    if (!rules?.serviceKey || !rules.configurationId || !Number.isSafeInteger(rules.version) || Number(rules.version) < 1) throw stale();
    // Use the same key as saveDeliveryConfiguration, including for unscheduled pickups.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${rules.serviceKey}))`;
    const now = new Date();
    const current = await tx.deliveryServiceDefinition.findFirst({
      where: {
        id: rules.configurationId, versionNumber: rules.version, stableKey: rules.serviceKey, status: "ACTIVE",
        effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      select: { pricingPolicy: true },
    });
    const policy = current?.pricingPolicy as { active?: boolean; stableKey?: string; businessModuleId?: string | null } | null;
    if (!policy?.active || policy.stableKey !== rules.serviceKey ||
        (policy.businessModuleId ?? null) !== (rules.businessModuleId ?? null)) throw stale();
  }
  if (rules?.businessModuleId) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${"business-module-governance"}))`;
    const available = await tx.businessModule.findFirst({
      where: { id: rules.businessModuleId, enabled: true, publicEnabled: true, archivedAt: null, kind: { in: ["COURIER", "HYBRID"] } },
      select: { id: true },
    });
    if (!available) throw new PricingError("BUSINESS_MODULE_UNAVAILABLE", "This service is no longer available. Request a new quote.", 409);
  }
}
