import { describe, expect, it, vi } from "vitest";
import { createPrismaMarketplaceFinalizationRepository } from "@/lib/marketplace-checkout/prisma-marketplace-finalization.repository";
import { assertFrozenReservationCoverage } from "@/lib/marketplace-checkout/review-inventory";

const line = { inventoryTrackingMode: "TRACKED" as const, inventoryItemId: "goods", inventoryLocationId: "shop", quantity: 1 };
const made = { inventoryTrackingMode: "MADE_TO_ORDER" as const, inventoryItemId: "cake", inventoryLocationId: null, quantity: 4 };
const held = { quantity: 2, inventoryLevel: { inventoryItemId: "goods", locationId: "shop" } };

describe("payment finalization with inventory mode snapshots", () => {
  it("matches mixed orders and configured lines exactly before consuming any physical stock", () => {
    expect(() => assertFrozenReservationCoverage([line, line, made], [held])).not.toThrow();
    expect(() => assertFrozenReservationCoverage([line, made], [held])).toThrow();
    expect(() => assertFrozenReservationCoverage([line, line, made], [])).toThrow();
    expect(() => assertFrozenReservationCoverage([made], [held])).toThrow();
    expect(() => assertFrozenReservationCoverage([{ ...line, quantity: 2, inventoryLocationId: "other" }], [held])).toThrow();
    expect(() => assertFrozenReservationCoverage([{ ...line, inventoryTrackingMode: null }], [])).toThrow();
    expect(() => assertFrozenReservationCoverage([], [])).toThrow();
  });

  it("consumes a non-stock reservation with no level locks or stock movements", async () => {
    const update = vi.fn();
    const db = {
      marketplaceInventoryReservation: { findUnique: async () => ({ checkoutId: "cart", items: [] }), update },
      marketplaceCheckout: { findUniqueOrThrow: async () => ({ reviewVersion: 3 }) },
      marketplaceCheckoutLineSnapshot: { findMany: vi.fn().mockResolvedValue([made, { ...made, inventoryTrackingMode: "UNTRACKED" }]) },
    };
    const repo = createPrismaMarketplaceFinalizationRepository(db);
    await repo.consumeReservation("hold", "payment", "verified");
    expect(update).toHaveBeenCalledWith({ where: { id: "hold" }, data: expect.objectContaining({ status: "CONSUMED", paymentId: "payment" }) });
    expect(db.marketplaceCheckoutLineSnapshot.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { checkoutId: "cart", reviewVersion: 3 } }));
  });
});
