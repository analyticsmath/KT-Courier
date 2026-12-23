import { requestStoreContextId } from "@/lib/client-platform/store-access";
import { membershipAllows } from "@/lib/client-platform/store-permissions";
import { prisma } from "@/lib/db/prisma";
import type { Store, PrismaClient, Prisma } from "@prisma/client";
import type { AuthenticatedUser } from "@/types/domain";

export type StoreActorRelationship = "OWNER" | "EMPLOYEE";

export interface StoreActorContext {
  storeId: string;
  relationship: StoreActorRelationship;
  permissions: readonly string[];
  storeStatus: string;
  ownerUserId: string;
  staffAuthorizationStatus: "ENFORCED";
}

type StoreDb = PrismaClient | Prisma.TransactionClient;

/** A selection identifies the workspace only. Resolve the relationship and
 * permissions together so ambiguous ownership cannot fall through to staff. */
async function selectedRelationship(userId: string, db: StoreDb) {
  const storeId = await requestStoreContextId();
  const owned = await db.store.findMany({
    where: { ownerUserId: userId, ...(storeId ? { id: storeId } : {}) }, take: 2,
  });
  if (owned.length > 1) return null;
  const ownerStore = owned[0];
  if (ownerStore && ["SUSPENDED", "DISABLED"].includes(ownerStore.status)) return null;
  if (ownerStore && storeId) return { store: ownerStore, owner: true, permissions: ["*"] };
  const memberships = await db.storeEmployeeMembership.findMany({
    where: {
      userId, status: "ACTIVE", store: { status: "ACTIVE" },
      ...(storeId ? { storeId } : ownerStore ? { storeId: { not: ownerStore.id } } : {}),
    },
    include: { store: true }, take: 2,
  });
  if (ownerStore) return memberships.length ? null : { store: ownerStore, owner: true, permissions: ["*"] };
  if (memberships.length !== 1) return null;
  const { store, permissions } = memberships[0];
  return { store, owner: false, permissions: Array.isArray(permissions) ? permissions.filter((p): p is string => typeof p === "string") : [] };
}

export async function getStoreForUser(
  userId: string,
  db: StoreDb = prisma,
  section?: import("@/lib/client-platform/store-permissions").StoreModule,
): Promise<Store | null> {
  try {
    const access = await selectedRelationship(userId, db);
    return access && (access.owner || (section && membershipAllows(access.permissions, section))) ? access.store : null;
  } catch {
    return null;
  }
}

/**
 * Resolves active store context for an authenticated user.
 * Returns null if user is not a STORE account or has no associated store.
 */
export async function resolveStoreContext(
  user: AuthenticatedUser | null,
  db: PrismaClient | Prisma.TransactionClient = prisma,
): Promise<Store | null> {
  if (!user || user.role !== "STORE" || user.status !== "ACTIVE") return null;
  return getStoreForUser(user.id, db);
}

/**
 * Resolves canonical store actor context containing store ID, relationship, permissions, and status.
 * Staff authorization uses the active membership without changing the actor identity.
 */
export async function resolveStoreActorContext(
  user: AuthenticatedUser | null,
  db: PrismaClient | Prisma.TransactionClient = prisma,
): Promise<StoreActorContext | null> {
  if (
    !user ||
    user.status !== "ACTIVE" ||
    !["CUSTOMER", "STORE"].includes(user.role)
  )
    return null;

  const access = await selectedRelationship(user.id, db);
  if (!access?.store.ownerUserId) return null;
  return {
    storeId: access.store.id,
    relationship: access.owner ? "OWNER" : "EMPLOYEE",
    permissions: access.permissions,
    storeStatus: access.store.status,
    ownerUserId: access.store.ownerUserId,
    staffAuthorizationStatus: "ENFORCED",
  };
}
