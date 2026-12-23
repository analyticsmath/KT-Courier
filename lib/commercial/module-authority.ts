import { prisma } from "@/lib/db/prisma";
import type { Prisma } from "@prisma/client";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";

/** Category mappings are explicitly selected by an administrator, never inferred
 * from product titles. One basket group must have an unambiguous module. */
export function classifyMarketplaceModules(rows: readonly { moduleId: string | null; enabled: boolean }[]) {
  if (rows.some(row => row.moduleId && !row.enabled)) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "A selected product's business module is not currently available.");
  const modules = new Set(rows.map(row => row.moduleId));
  if (modules.size > 1) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "This store group contains different commercial modules. Please purchase these items in separate orders.");
  return [...modules][0] ?? null;
}
export async function resolveMarketplaceModule(offerReferences: readonly string[], storeId: string, db: Pick<Prisma.TransactionClient, "storeCatalogOffer"> = prisma) {
  if (!offerReferences.length) return null;
  const references = [...new Set(offerReferences)];
  const offers = await db.storeCatalogOffer.findMany({
    where: { storeId, publicReference: { in: references } },
    select: { product: { select: { primaryCategory: { select: { businessModuleId: true, businessModule: { select: { enabled: true, publicEnabled: true, archivedAt: true, kind: true } } } } } } },
  });
  if (offers.length !== references.length) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Current product module evidence is missing. Review your basket.");
  return classifyMarketplaceModules(offers.map(offer => {
    const category = offer.product.primaryCategory;
    const businessModule = category.businessModule;
    return { moduleId: category.businessModuleId, enabled: !!businessModule?.enabled && businessModule.publicEnabled && !businessModule.archivedAt && businessModule.kind !== "COURIER" };
  }));
}
