import type { Prisma } from "@prisma/client";

export type StoreQuotaKind = "STORE_CATALOG_QUOTA" | "STORE_ORDER_QUOTA";
type QuotaGrant = { publicReference: string; originalQuantity: number | null; effectiveFrom: Date; effectiveUntil: Date };
type QuotaReader = Pick<Prisma.TransactionClient, "catalogProduct" | "marketplaceCheckoutStoreGroup" | "subscriptionEntitlementGrant">;

/** Persisted products and inventory holds are the usage evidence. One hold
 * counts one store order, regardless of line count. Released/expired unpaid
 * holds restore capacity; consumed/uncertain holds never free capacity early. */
export async function remainingStoreQuota(db: QuotaReader, storeId: string, kind: StoreQuotaKind, grant: QuotaGrant) {
  const period = { gte: grant.effectiveFrom, lt: grant.effectiveUntil };
  const used = kind === "STORE_CATALOG_QUOTA"
    ? await db.catalogProduct.count({ where: { scope: "STORE_PRIVATE", sourceStoreId: storeId, createdAt: period } })
    : await db.marketplaceCheckoutStoreGroup.count({ where: {
        storeId, checkout: { reservations: { some: {
          createdAt: period,
          status: { in: ["ACTIVE", "PAYMENT_PENDING_HOLD", "PAYMENT_UNCERTAIN", "CONSUMED", "RECONCILIATION_REQUIRED"] },
        } } },
      } });
  // Malformed quota definitions must not accidentally mean unlimited.
  return Math.max(0, (grant.originalQuantity ?? 0) - used);
}

export async function lockAndCheckStoreQuota(tx: Prisma.TransactionClient, storeId: string, kind: StoreQuotaKind, at: Date): Promise<boolean> {
  // Called inside the same transaction as the actual product/hold mutation.
  await tx.$queryRaw`SELECT TRUE AS locked FROM pg_advisory_xact_lock(hashtextextended(${`subscription-quota:${kind}:${storeId}`}, 0))`;
  const grants = await tx.subscriptionEntitlementGrant.findMany({
    where: {
      storeId, subjectType: "STORE", status: { in: ["ACTIVE", "EXHAUSTED"] }, valueType: "QUANTITY",
      effectiveFrom: { lte: at }, effectiveUntil: { gt: at },
      billingCycle: { status: "PAID" }, contract: { status: { in: ["ACTIVE", "PAUSED", "CANCELLATION_SCHEDULED"] } },
      benefitDefinition: { benefitType: kind, permittedConsumingPhase: kind === "STORE_CATALOG_QUOTA" ? "STORE_OPERATIONS" : "CHECKOUT_REVIEW" },
    },
    select: { publicReference: true, originalQuantity: true, effectiveFrom: true, effectiveUntil: true },
  });
  // No paid quota means no subscription-specific restriction on core commerce.
  // Multiple overlapping paid caps must all be respected, never added together.
  for (const grant of grants) if (await remainingStoreQuota(tx, storeId, kind, grant) < 1) return false;
  return true;
}
