import type { MarketplaceCheckoutLineSnapshot, Prisma } from "@prisma/client";
import { MarketplaceCheckoutError } from "./errors";
import type { ReservationLine } from "./inventory-reservation.service";

type Snapshot = Pick<MarketplaceCheckoutLineSnapshot,
  "id" | "reviewVersion" | "offerReference" | "quantity" | "inventoryItemId" | "inventoryLocationId">;
type Group = { storeId: string; lines: readonly Snapshot[] };
type Demand = Omit<Snapshot, "reviewVersion"> & { storeId: string };

function reviewRequired(): never {
  throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED",
    "The selected items are no longer available in the requested quantities at an active location. Review your cart.");
}

/**
 * Options can give one offer several independently priced lines. Reserve its
 * combined demand once, without changing the line snapshots used for payment,
 * fulfilment or refunds. One source level must cover each inventory binding.
 */
export async function resolveReviewInventory(
  db: Pick<Prisma.TransactionClient, "catalogInventoryItem">,
  groups: readonly Group[], reviewVersion: number,
): Promise<ReservationLine[]> {
  const demands = new Map<string, Demand>();
  const seen = new Set<string>();
  for (const group of groups) {
    for (const line of group.lines) {
      if (line.reviewVersion !== reviewVersion) continue;
      if (!line.id || seen.has(line.id) || !group.storeId || !line.offerReference ||
          !Number.isSafeInteger(line.quantity) || line.quantity < 1) reviewRequired();
      seen.add(line.id);
      const key = JSON.stringify([group.storeId, line.offerReference, line.inventoryLocationId ?? null]);
      const existing = demands.get(key);
      if (existing && existing.inventoryItemId && line.inventoryItemId && existing.inventoryItemId !== line.inventoryItemId) reviewRequired();
      const quantity = (existing?.quantity ?? 0) + line.quantity;
      if (quantity > 2_147_483_647) reviewRequired();
      demands.set(key, {
        storeId: group.storeId, id: existing?.id ?? line.id, offerReference: line.offerReference,
        inventoryItemId: existing?.inventoryItemId ?? line.inventoryItemId,
        inventoryLocationId: line.inventoryLocationId, quantity,
      });
    }
  }
  if (!demands.size) reviewRequired();
  return Promise.all([...demands.values()].map(async demand => {
    const item = await db.catalogInventoryItem.findFirst({
      where: {
        ...(demand.inventoryItemId && { id: demand.inventoryItemId }),
        offer: { publicReference: demand.offerReference, storeId: demand.storeId },
      },
      select: {
        publicReference: true,
        levels: {
          where: {
            ...(demand.inventoryLocationId && { locationId: demand.inventoryLocationId }),
            location: { storeId: demand.storeId, status: "ACTIVE" },
            available: { gte: demand.quantity },
          },
          select: { id: true, locationId: true }, orderBy: { id: "asc" }, take: 1,
        },
      },
    });
    const level = item?.levels[0];
    if (!item || !level) reviewRequired();
    return {
      lineReference: demand.id, inventoryLevelId: level.id, inventoryItemReference: item.publicReference,
      locationReference: level.locationId, quantity: demand.quantity,
    };
  }));
}
