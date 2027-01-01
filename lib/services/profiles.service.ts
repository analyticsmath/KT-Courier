import { storeEditVersion, StoreEditConflict } from "@/lib/storefront/store-edit-version";
import type { Prisma } from "@prisma/client";
import { storeAccess } from "@/lib/client-platform/store-access";
import { parseStoreOperatingHours, type StoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";
import { prisma } from "@/lib/db/prisma";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import {
  toCustomerProfileDto,
  toStoreProfileDto,
  type CustomerProfileDto,
  type StoreProfileDto,
} from "@/lib/dto/user.dto";

// ─── Customer profile ─────────────────────────────────────────────────────────

export async function getCustomerProfile(
  userId: string,
): Promise<CustomerProfileDto | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { customerProfile: true },
  });
  if (!user) return null;
  return toCustomerProfileDto(user, user.customerProfile);
}

export interface UpdateCustomerProfileInput {
  name?: string;
  phone?: string;
}

export async function updateCustomerProfile(
  userId: string,
  input: UpdateCustomerProfileInput,
): Promise<CustomerProfileDto> {
  const user = await prisma.user.update({
    where: { id: userId },
    data: {
      ...(input.name !== undefined && { name: input.name || null }),
      ...(input.phone !== undefined && { phone: input.phone || null }),
    },
    include: { customerProfile: true },
  });

  // Keep CustomerProfile in sync
  if (user.customerProfile) {
    await prisma.customerProfile.update({
      where: { userId },
      data: {
        ...(input.name !== undefined && { displayName: input.name || null }),
        ...(input.phone !== undefined && { defaultPhone: input.phone || null }),
      },
    });
  } else {
    await prisma.customerProfile.create({
      data: {
        userId,
        displayName: input.name || null,
        defaultPhone: input.phone || null,
      },
    });
  }

  const updated = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { customerProfile: true },
  });
  return toCustomerProfileDto(updated, updated.customerProfile);
}

// ─── Store profile ────────────────────────────────────────────────────────────

export async function getStoreProfile(
  userId: string,
  explicitStoreId?: string | null,
): Promise<StoreProfileDto | null> {
  const access = await storeAccess(userId, "settings", explicitStoreId);
  const [user, profile] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId } }),
    access.store.ownerUserId
      ? prisma.storeProfile.findUnique({
          where: {
            userId: access.store.ownerUserId,
            user: { ownedStores: { none: { id: { not: access.store.id } } } },
          },
        })
      : null,
  ]);
  return user ? toStoreProfileDto(user, profile, access.store) : null;
}

export interface UpdateStoreProfileInput {
  expectedProfileVersion?: string;
  storeName?: string;
  contactPerson?: string;
  businessPhone?: string;
  businessEmail?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  operatingHours?: StoreOperatingHours;
}

export async function updateStoreProfile(
  userId: string,
  input: UpdateStoreProfileInput,
  explicitStoreId?: string | null,
): Promise<StoreProfileDto> {
  const access = await storeAccess(userId, "settings", explicitStoreId);
  const store = access.store;
  if (!store.ownerUserId)
    throw new Error("Business owner record is unavailable.");
  const profileData = {
    ...(input.storeName !== undefined && { storeName: input.storeName }),
    ...(input.contactPerson !== undefined && {
      contactPerson: input.contactPerson || null,
    }),
    ...(input.businessPhone !== undefined && {
      businessPhone: input.businessPhone || null,
    }),
    ...(input.businessEmail !== undefined && {
      businessEmail: input.businessEmail || null,
    }),
  };

  const normalized = (value: string | null | undefined) =>
    (value ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-ZA");
  const nameChanged =
    input.storeName !== undefined && normalized(input.storeName) !== normalized(store.name);
  const addressChanged =
    (input.addressLine1 !== undefined && normalized(input.addressLine1) !== normalized(store.addressLine1)) ||
    (input.addressLine2 !== undefined && normalized(input.addressLine2) !== normalized(store.addressLine2)) ||
    (input.city !== undefined && normalized(input.city) !== normalized(store.city)) ||
    (input.province !== undefined && normalized(input.province) !== normalized(store.province)) ||
    (input.postalCode !== undefined && normalized(input.postalCode) !== normalized(store.postalCode)) ||
    (input.country !== undefined && normalized(input.country) !== normalized(store.country));

  const operatingHoursChanged = input.operatingHours !== undefined &&
    JSON.stringify(input.operatingHours) !== JSON.stringify(parseStoreOperatingHours(store.operatingHours));
  const businessContactChanged = (input.contactPerson !== undefined && normalized(input.contactPerson) !== normalized(store.contactName)) ||
    (input.businessPhone !== undefined && normalized(input.businessPhone) !== normalized(store.contactPhone)) ||
    (input.businessEmail !== undefined && normalized(input.businessEmail) !== normalized(store.contactEmail));
  const readinessChanged = nameChanged || addressChanged || operatingHoursChanged || businessContactChanged;

  // Update Store address/contact fields (slug stays stable after creation)
  const storeData = {
    ...(input.storeName !== undefined && { name: input.storeName }),
    ...(input.contactPerson !== undefined && {
      contactName: input.contactPerson || null,
    }),
    ...(input.businessPhone !== undefined && {
      contactPhone: input.businessPhone || null,
    }),
    ...(input.businessEmail !== undefined && {
      contactEmail: input.businessEmail || null,
    }),
    ...(input.addressLine1 !== undefined && {
      addressLine1: input.addressLine1 || null,
    }),
    ...(input.addressLine2 !== undefined && {
      addressLine2: input.addressLine2 || null,
    }),
    ...(input.city !== undefined && { city: input.city || null }),
    ...(input.province !== undefined && { province: input.province || null }),
    ...(input.postalCode !== undefined && {
      postalCode: input.postalCode || null,
    }),
    ...(input.country !== undefined && { country: input.country }),
    ...(input.operatingHours !== undefined && {
      operatingHours: input.operatingHours as Prisma.InputJsonValue,
    }),
    ...(addressChanged ? { featured: false } : {}),
    ...(readinessChanged ? { commerceReadinessRevision: { increment: 1 } } : {}),
  };

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${store.id} FOR UPDATE`;
    const locked = await tx.store.findUniqueOrThrow({ where: { id: store.id } });
    if (locked.ownerUserId !== store.ownerUserId || locked.updatedAt.getTime() !== store.updatedAt.getTime() ||
        (input.expectedProfileVersion && input.expectedProfileVersion !== storeEditVersion(locked, "profile"))) {
      throw new StoreEditConflict();
    }
    let profile = null;
    // The legacy profile is keyed by user. It cannot represent several stores.
    if (await tx.store.count({ where: { ownerUserId: store.ownerUserId } }) === 1) {
      profile = await tx.storeProfile.upsert({
        where: { userId: store.ownerUserId! },
        create: {
          userId: store.ownerUserId!,
          storeName: input.storeName ?? store.name,
          ...profileData,
        },
        update: profileData,
      });
    }
    const client = tx as unknown as {
      storeCheckoutCertification?: Partial<typeof prisma.storeCheckoutCertification>;
      storefrontStoreDocument?: { updateMany?: unknown };
    };
    if (addressChanged && typeof client.storeCheckoutCertification?.updateMany === "function") {
      await tx.storeCheckoutCertification.updateMany({
        where: { storeId: store.id, status: "APPROVED" },
        data: { status: "REVOKED", revision: { increment: 1 } },
      });
    }
    const saved = await tx.store.update({ where: { id: store.id }, data: storeData });
    if (readinessChanged && client.storefrontStoreDocument) {
      await rebuildStorefrontStoreDocument(store.id, tx);
    }
    await tx.adminActivityLog.create({
      data: {
        actorUserId: userId,
        action: "UPDATE",
        entityType: "Store",
        entityId: store.id,
        message: "Business settings updated",
        metadata: {
          fields: Object.keys(input).filter(key => key !== "expectedProfileVersion"),
          relationship: access.owner ? "OWNER" : "EMPLOYEE",
          nameChanged,
          addressChanged,
          operatingHoursChanged,
          businessContactChanged,
        },
      },
    });
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    return toStoreProfileDto(user, profile, saved);
  });
}
