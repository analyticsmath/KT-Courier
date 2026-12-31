import { storeAccess } from "@/lib/client-platform/store-access";
import { selectStorePickupCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";
import { prisma } from "@/lib/db/prisma";
import { Prisma } from "@prisma/client";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import type { Address, Store } from "@/types/db";
import type { StorePickupAddressInput } from "@/lib/validation/address-book";
import {
  toSavedAddressDto,
  type SavedAddressDto,
} from "@/lib/services/customer-addresses.service";

// Checkout evidence is bound to the store that owns the saved row. The
// shared customer address projection intentionally omits that association.
type StorePickupAddressDto = SavedAddressDto & { storeId: string };

function toStorePickupAddressDto(address: Address, storeId: string): StorePickupAddressDto {
  if (address.type !== "PICKUP" || !address.storeId || address.storeId !== storeId) {
    throw new Error("Pickup address does not belong to the selected store.");
  }
  return { ...toSavedAddressDto(address), storeId: address.storeId };
}

export interface StorePickupAddressState {
  store: Pick<
    Store,
    | "id"
    | "name"
    | "contactName"
    | "contactPhone"
    | "addressLine1"
    | "addressLine2"
    | "city"
    | "province"
    | "postalCode"
    | "country"
    | "defaultPickupAddressId"
  >;
  pickupAddress: StorePickupAddressDto | null;
}

export async function getStorePickupAddress(
  userId: string,
  section: "settings" | "deliveries" = "settings",
  explicitStoreId?: string | null,
): Promise<StorePickupAddressState | null> {
  const access = await storeAccess(userId, section, explicitStoreId);
  return getStorePickupAddressForStore(access.store.id);
}

/** Caller must first authorize access to the specific store. */
export async function getStorePickupAddressForStore(storeId: string): Promise<StorePickupAddressState | null> {
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    include: {
      defaultPickupAddress: true,
      // The quote authority already accepts a complete, store-owned saved
      // PICKUP when a stale default pointer is absent or incomplete.
      // Use the same selection rule in the vendor workspace.
      savedAddresses: { where: { type: "PICKUP" }, orderBy: { createdAt: "asc" } },
    },
  });

  if (!store) return null;

  const pickup = selectStorePickupCandidate(
    store.id,
    store.defaultPickupAddress,
    store.savedAddresses,
  );
  return {
    store,
    pickupAddress: pickup ? toStorePickupAddressDto(pickup, storeId) : null,
  };
}

function createAddressData(storeId: string, input: StorePickupAddressInput) {
  return {
    storeId,
    type: "PICKUP" as const,
    label: input.label ?? "Default pickup",
    isDefault: true,
    contactName: input.contactName ?? null,
    contactPhone: input.contactPhone ?? null,
    line1: input.line1,
    line2: input.line2 ?? null,
    suburb: input.suburb ?? null,
    city: input.city ?? null,
    province: input.province ?? null,
    postalCode: input.postalCode ?? null,
    country: input.country ?? "South Africa",
    accessNotes: input.accessNotes ?? null,
    formattedAddress: input.formattedAddress ?? null,
    placeId: input.placeId ?? null,
    latitude: input.latitude ?? null,
    longitude: input.longitude ?? null,
  };
}

function updateAddressData(input: StorePickupAddressInput) {
  return {
    type: "PICKUP" as const,
    label: input.label ?? "Default pickup",
    isDefault: true,
    contactName: input.contactName ?? null,
    contactPhone: input.contactPhone ?? null,
    line1: input.line1,
    line2: input.line2 ?? null,
    suburb: input.suburb ?? null,
    city: input.city ?? null,
    province: input.province ?? null,
    postalCode: input.postalCode ?? null,
    country: input.country ?? "South Africa",
    accessNotes: input.accessNotes ?? null,
    formattedAddress: input.formattedAddress ?? null,
    placeId: input.placeId ?? null,
    latitude: input.latitude ?? null,
    longitude: input.longitude ?? null,
  };
}

function storeAddressData(input: StorePickupAddressInput, current: Pick<Store, "contactName" | "contactPhone">) {
  return {
    // Collection contacts belong to the Address. Preserve independently
    // maintained business contacts; only populate a legacy missing field.
    ...(!current.contactName?.trim() && input.contactName?.trim() ? { contactName: input.contactName.trim() } : {}),
    ...(!current.contactPhone?.trim() && input.contactPhone?.trim() ? { contactPhone: input.contactPhone.trim() } : {}),
    addressLine1: input.line1,
    addressLine2: input.suburb?.trim() || input.line2 || null,
    city: input.city ?? null,
    province: input.province ?? null,
    postalCode: input.postalCode ?? null,
    country: input.country ?? "South Africa",
  };
}

/** A mapped collection location is part of the store's live checkout authority.
 * A new pickup pin or locality requires fresh route/checkout certification.
 * Changing only contact instructions must not unnecessarily delist a store.
 */
export function hasStorePickupLocationChanged(
  previous: Pick<Address, "line1" | "line2" | "suburb" | "city" | "province" | "postalCode" | "country" | "placeId" | "latitude" | "longitude"> | null,
  next: StorePickupAddressInput,
): boolean {
  if (!previous) return true;
  const normalized = (value: string | null | undefined) => (value ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-ZA");
  for (const field of ["line1", "city", "province", "postalCode", "country", "placeId"] as const) {
    if (normalized(previous[field]) !== normalized(next[field] ?? (field === "country" ? "South Africa" : ""))) return true;
  }
  // A legacy pickup used line2 for suburb. A new address can use a dedicated
  // suburb with a separate unit/line2. Moving the *same* suburb to its canonical
  // field (including a temporarily duplicated legacy line2) does not move the
  // physical pickup and must not revoke a valid checkout certificate.
  const oldSuburb = normalized(previous.suburb?.trim() || previous.line2);
  const newSuburb = normalized(next.suburb?.trim() || next.line2);
  if (oldSuburb !== newSuburb) return true;
  const oldUnit = previous.suburb?.trim() && normalized(previous.line2) !== oldSuburb ? normalized(previous.line2) : "";
  const newUnit = next.suburb?.trim() && normalized(next.line2) !== newSuburb ? normalized(next.line2) : "";
  if (oldUnit !== newUnit) return true;
  return Number(previous.latitude) !== next.latitude || Number(previous.longitude) !== next.longitude;
}

export async function upsertStorePickupAddress(
  userId: string,
  input: StorePickupAddressInput,
  explicitStoreId?: string | null,
): Promise<StorePickupAddressDto | null> {
  const store = (await storeAccess(userId, "settings", explicitStoreId)).store;

  if (!store) return null;

  return upsertStorePickupAddressForStore(store.id, userId, input);
}

/** Caller must first authorize the actor to update this specific store. */
export async function upsertStorePickupAddressForStore(
  storeId: string,
  actorUserId: string,
  input: StorePickupAddressInput,
): Promise<StorePickupAddressDto | null> {
  const store = { id: storeId };

  return prisma.$transaction(async (tx) => {
    // Serialize with administrative store activation. The live projection and
    // any recertification state change must commit with the new pickup address.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${store.id} FOR UPDATE`);
    const current = await tx.store.findUniqueOrThrow({
      where: { id: store.id },
      include: { defaultPickupAddress: true },
    });
    // Legacy/mislinked defaults are not authority to mutate a business or
    // another merchant's address into a courier collection point.
    const existingPickup = current.defaultPickupAddress?.type === "PICKUP"
      && current.defaultPickupAddress.storeId === store.id
      ? current.defaultPickupAddress : null;
    const locationChanged = hasStorePickupLocationChanged(existingPickup, input);
    await tx.address.updateMany({
      where: { storeId: store.id, type: "PICKUP", isDefault: true },
      data: { isDefault: false },
    });

    const existing = existingPickup && current.defaultPickupAddressId
      ? await tx.address.findFirst({
          where: { id: current.defaultPickupAddressId, storeId: store.id, type: "PICKUP" },
        })
      : null;
    const address: Address = existing?.type === "PICKUP" && existing.storeId === store.id
      ? await tx.address.update({
          where: { id: existing.id },
          data: updateAddressData(input),
        })
      : await tx.address.create({ data: createAddressData(store.id, input) });

    // Moving/setting collection coordinates invalidates route/checkout certification and
    // bumps commerceReadinessRevision without stripping Business Account ACTIVE status.
    const revokedCert = locationChanged
      ? await tx.storeCheckoutCertification.updateMany({
          where: { storeId: store.id, status: "APPROVED" },
          data: { status: "REVOKED", revision: { increment: 1 } },
        })
      : { count: 0 };
    const previouslyLiveOrCertified = locationChanged && (revokedCert.count > 0 || Boolean(current.featured));

    await tx.store.update({
      where: { id: store.id },
      data: {
        ...storeAddressData(input, current),
        defaultPickupAddressId: address.id,
        ...(locationChanged ? { featured: false, commerceReadinessRevision: { increment: 1 } } : {}),
      },
    });
    if (locationChanged) {
      await rebuildStorefrontStoreDocument(store.id, tx);
    }

    await tx.adminActivityLog.create({
      data: {
        actorUserId,
        action: "UPDATE",
        entityType: "Store",
        entityId: store.id,
        message: "Business collection address updated",
        metadata: {
          addressId: address.id,
          locationChanged,
          liveStatusRevoked: previouslyLiveOrCertified,
          ...(previouslyLiveOrCertified
            ? { reason: "PICKUP_CHANGED_REQUIRES_ROUTE_AND_CHECKOUT_RECERTIFICATION" }
            : {}),
        },
      },
    });
    return toStorePickupAddressDto(address, store.id);
  });
}
