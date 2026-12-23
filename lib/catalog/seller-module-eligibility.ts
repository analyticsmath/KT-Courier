import type { Prisma } from "@prisma/client";
import { CatalogPolicyError } from "./errors";

const openToSellers = {
  enabled: true, publicEnabled: true, storeOnboardingEnabled: true, archivedAt: null,
  kind: { in: ["MARKETPLACE", "HYBRID"] },
} satisfies Prisma.BusinessModuleWhereInput;

// General categories remain available. A mapped category must explicitly
// permit product onboarding in addition to allowing public sales.
export const sellerCategoryScope = {
  OR: [{ businessModuleId: null }, { businessModule: { is: openToSellers } }],
} satisfies Prisma.CatalogCategoryWhereInput;

export async function assertSellerModuleOpen(
  db: Pick<Prisma.TransactionClient, "businessModule">, moduleId: string | null,
) {
  if (!moduleId) return;
  const eligible = await db.businessModule.findFirst({
    where: { id: moduleId, ...openToSellers }, select: { id: true },
  });
  if (!eligible) throw new CatalogPolicyError(
    "BUSINESS_MODULE_ONBOARDING_UNAVAILABLE",
    "New listings are closed for this category. Choose another category or contact KT Couriers.",
  );
}
