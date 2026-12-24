import type { MarketplaceCheckoutLineSnapshot, Prisma } from "@prisma/client";
import { MarketplaceCheckoutError } from "./errors";
import type { ReservationLine } from "./inventory-reservation.service";

type Snapshot = Pick<MarketplaceCheckoutLineSnapshot,
  "id" | "reviewVersion" | "offerReference" | "quantity" | "inventoryItemId" | "inventoryLocationId" | "inventoryTrackingMode">;
type Group = { storeId: string; lines: readonly Snapshot[] };
type Demand = Omit<Snapshot, "reviewVersion"> & { storeId: string };

function reviewRequired(): never {
  throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED",
    "The selected items are no longer available in the requested quantities at an active location. Review your cart.");
}

export function usesPhysicalStock(mode: Snapshot["inventoryTrackingMode"]): boolean {
  // Earlier snapshots lack a recorded mode. Preserve their physical obligations.
  return mode !== "UNTRACKED" && mode !== "MADE_TO_ORDER";
}

export async function readReviewInventoryBindings(
  db: Pick<Prisma.TransactionClient, "catalogInventoryItem">,
  storeId: string, references: string[],
) {
  const items = await db.catalogInventoryItem.findMany({
    where: { offer: { storeId, publicReference: { in: references } } },
    select: { id: true, trackingMode: true, offer: { select: { publicReference: true, inventoryTrackingMode: true } } },
  });
  const bindings = new Map(items.map(item => {
    if (item.trackingMode !== item.offer.inventoryTrackingMode) reviewRequired();
    return [item.offer.publicReference, { inventoryItemId: item.id, inventoryTrackingMode: item.trackingMode }] as const;
  }));
  if (references.some(reference => !bindings.has(reference))) reviewRequired();
  return bindings;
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
      if (existing && existing.inventoryTrackingMode !== line.inventoryTrackingMode) reviewRequired();
      if (existing && existing.inventoryItemId && line.inventoryItemId && existing.inventoryItemId !== line.inventoryItemId) reviewRequired();
      const quantity = (existing?.quantity ?? 0) + line.quantity;
      if (quantity > 2_147_483_647) reviewRequired();
      demands.set(key, {
        storeId: group.storeId, id: existing?.id ?? line.id, offerReference: line.offerReference,
        inventoryItemId: existing?.inventoryItemId ?? line.inventoryItemId,
        inventoryLocationId: line.inventoryLocationId, inventoryTrackingMode: line.inventoryTrackingMode, quantity,
      });
    }
  }
  if (!demands.size) reviewRequired();
  const rows = await Promise.all([...demands.values()].map(async demand => {
    const item = await db.catalogInventoryItem.findFirst({
      where: {
        ...(demand.inventoryItemId && { id: demand.inventoryItemId }),
        offer: { publicReference: demand.offerReference, storeId: demand.storeId },
      },
      select: {
        publicReference: true, trackingMode: true, offer: { select: { inventoryTrackingMode: true } },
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
    if (!item || item.offer.inventoryTrackingMode !== item.trackingMode ||
        (demand.inventoryTrackingMode && demand.inventoryTrackingMode !== item.trackingMode)) reviewRequired();
    if (!usesPhysicalStock(demand.inventoryTrackingMode)) {
      if (!demand.inventoryItemId || demand.inventoryLocationId) reviewRequired();
      return null;
    }
    const level = item.levels[0];
    if (!level) reviewRequired();
    return {
      lineReference: demand.id, inventoryLevelId: level.id, inventoryItemReference: item.publicReference,
      locationReference: level.locationId, quantity: demand.quantity,
    };
  }));
  return rows.filter(row => row !== null);
}

type FrozenStock = Pick<Snapshot, "inventoryTrackingMode" | "inventoryItemId" | "inventoryLocationId" | "quantity">;
type HeldStock = { quantity: number; inventoryLevel: { inventoryItemId: string; locationId: string } };

/** Reconcile the exact frozen demand before posting any sale movements. */
export function assertFrozenReservationCoverage(sources: readonly FrozenStock[], items: readonly HeldStock[]) {
  if (!sources.length) reviewRequired();
  // Historical reviews predate mode capture. They always require physical
  // reservations, whose balances are independently verified under lock.
  if (sources.every(source => source.inventoryTrackingMode == null)) {
    if (!items.length) reviewRequired();
    return;
  }
  const remaining = items.map(item => item.quantity);
  for (const source of sources) {
    if (!source.inventoryTrackingMode || !source.inventoryItemId || source.quantity <= 0) reviewRequired();
    const eligible = items.flatMap(({ inventoryLevel }, index) =>
      inventoryLevel.inventoryItemId === source.inventoryItemId &&
      (!source.inventoryLocationId || source.inventoryLocationId === inventoryLevel.locationId) ? [index] : []);
    if (!usesPhysicalStock(source.inventoryTrackingMode)) {
      if (source.inventoryLocationId || eligible.length) reviewRequired();
      continue;
    }
    if (eligible.length !== 1) reviewRequired();
    remaining[eligible[0]] -= source.quantity;
  }
  if (remaining.some(value => value !== 0)) reviewRequired();
}
