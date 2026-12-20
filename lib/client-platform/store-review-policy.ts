import type { Prisma } from "@prisma/client";

// Source seller and customer are derived from the canonical paid order, never
// trusted from submitted identifiers or from a courier's legacy store link.
export const liveStoreReviewOrder = {
  operationalScope: "LIVE", isQaAcceptance: false,
  store: { isQaAcceptance: false },
  marketplaceOrder: { isQaAcceptance: false, customerUserId: { not: null } },
} satisfies Prisma.MarketplaceStoreOrderWhereInput;

export function eligibleStoreReviewOrder(customerId: string): Prisma.MarketplaceStoreOrderWhereInput {
  return { ...liveStoreReviewOrder, derivedStatus: "DELIVERED",
    marketplaceOrder: { isQaAcceptance: false, customerUserId: customerId, payment: { status: "SUCCEEDED" } } };
}
