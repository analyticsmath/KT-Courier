import { assertStoreOwnerReviewSnapshot, type StoreOwnerReviewSnapshot } from "@/lib/admin/store-owner-review-snapshot";
import { storeEditVersion, StoreEditConflict } from "@/lib/storefront/store-edit-version";
import { accountApprovalBlockers, accountRemedies } from "@/lib/admin/store-account-readiness";
import { matchesStoreMetrics, type StoreMetricsFilter } from "@/lib/admin/store-directory-filters";
import { readStoreApplicationFollowUpSummaries } from "@/lib/admin/store-application-follow-up";
import { getStoreCommissionReadinessBatch } from "@/lib/admin/store-commission-readiness";
import { noStoreOffers, readPublicStoreIds, readStoreOfferCounts } from "@/lib/storefront/sql-store-publication";
import { Prisma } from "@prisma/client";
import { parseStoreOperatingHours, type StoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";
import { prisma } from "@/lib/db/prisma";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { enforceGovernedModuleOrFallback } from "@/lib/governance/module-activation";
import { assertAdvertisingProductionReady, resolveAdvertisingGovernedReady } from "@/lib/advertising/production-lock";
import {
  toAdminStoreListItem,
  type AdminStoreListItem,
} from "@/lib/dto/user.dto";
import type { StoreStatus } from "@/types/db";
import { selectStorePickupCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";
import { describeStoreCollectionEvidence, type StoreCollectionEvidenceSummary } from "@/lib/admin/store-pickup-readiness";
import { classifyCensusStore } from "@/lib/admin/store-readiness-census";
import { getGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";

// ─── List ─────────────────────────────────────────────────────────────────────

export interface AdminStoreListOptions {
  status?: StoreStatus;
  draft?: boolean;
  corrections?: boolean;
  submitted?: boolean;
  live?: boolean;
  metrics?: StoreMetricsFilter;
  missingDefaultPickup?: boolean;
  checkoutBlocked?: boolean;
  featured?: boolean;
  search?: string;
  page: number;
  pageSize: number;
}

export interface AdminStoreListResult {
  data: (AdminStoreListItem & { pickupReadiness: StoreCollectionEvidenceSummary; checkoutBlockers: string[]; isQaAcceptance: boolean; productCount: number; marketplaceOrderCount: number; sellerRatingAverage: number | null; sellerRatingCount: number })[];
  total: number;
}

async function readStoreMetrics(ids: string[]) {
  return ids.length ? await prisma.$queryRaw<Array<{
    id: string; productCount: number; marketplaceOrderCount: number; sellerRatingAverage: number | null; sellerRatingCount: number;
  }>>(Prisma.sql`
    SELECT s.id,
      (SELECT COUNT(DISTINCT offer."productId")::int FROM "StoreCatalogOffer" offer
        WHERE offer."storeId" = s.id AND offer.status <> 'ARCHIVED') AS "productCount",
      (SELECT COUNT(*)::int FROM "MarketplaceStoreOrder" so JOIN "MarketplaceOrder" mo ON mo.id = so."marketplaceOrderId"
        WHERE so."storeId" = s.id AND so."operationalScope" = 'LIVE' AND NOT so."isQaAcceptance" AND NOT mo."isQaAcceptance") AS "marketplaceOrderCount",
      reviews.average AS "sellerRatingAverage", COALESCE(reviews.count, 0)::int AS "sellerRatingCount"
    FROM "Store" s
    LEFT JOIN LATERAL (
      SELECT AVG(r.rating)::float8 AS average, COUNT(*)::int AS count
      FROM "MarketplaceStoreReview" r JOIN "MarketplaceStoreOrder" so ON so.id = r."marketplaceStoreOrderId"
      JOIN "MarketplaceOrder" mo ON mo.id = so."marketplaceOrderId"
      WHERE so."storeId" = s.id AND so."operationalScope" = 'LIVE'
        AND NOT so."isQaAcceptance" AND NOT mo."isQaAcceptance" AND NOT s."isQaAcceptance" AND mo."customerUserId" IS NOT NULL
    ) reviews ON true
    WHERE s.id IN (${Prisma.join(ids)})
  `) : [];
}

export async function listStores(
  opts: AdminStoreListOptions
): Promise<AdminStoreListResult> {
  const { status, missingDefaultPickup, checkoutBlocked, featured, search, page, pageSize } = opts;
  const needsCompleteInventory = Boolean(missingDefaultPickup || checkoutBlocked);
  const skip = (page - 1) * pageSize;

  const where: Prisma.StoreWhereInput = {
    ...(status && { status }),
    ...(featured !== undefined && { featured }),
    ...(search && {
      OR: [
        { name: { contains: search, mode: "insensitive" as const } },
        { slug: { contains: search, mode: "insensitive" as const } },
        { contactEmail: { contains: search, mode: "insensitive" as const } },
        { contactName: { contains: search, mode: "insensitive" as const } },
      ],
    }),
  };

  // Filter across all matching IDs before applying page offsets. Fetch owners,
  // addresses and checkout evidence only for surviving candidates.
  let candidateMetrics: Awaited<ReturnType<typeof readStoreMetrics>> | undefined;
  const metricFilter = opts.metrics;
  const filterMetrics = metricFilter && Object.keys(metricFilter).length > 0;
  if (opts.corrections || opts.draft || opts.submitted || opts.live || filterMetrics) {
    if (opts.draft || opts.submitted) where.status = "PENDING";
    if (opts.corrections) where.status = { in: ["PENDING", "ACTIVE"] };
    if (opts.live) where.status = "ACTIVE";
    const candidates = await prisma.store.findMany({ where, select: { id: true } });
    const matching: string[] = [];
    if (filterMetrics) candidateMetrics = [];
    for (let start = 0; start < candidates.length; start += 250) {
      let ids = candidates.slice(start, start + 250).map(row => row.id);
      if (opts.corrections || opts.draft || opts.submitted) {
        const applications = await readStoreApplicationFollowUpSummaries(ids);
        ids = ids.filter(id => {
          const application = applications.get(id);
          if (opts.corrections) return Boolean(application?.requestedItem);
          if (application?.requestedItem) return false;
          return opts.draft ? !application?.submittedAt : Boolean(application?.submittedAt);
        });
      }
      if (opts.live) {
        const published = await readPublicStoreIds(prisma, ids);
        ids = ids.filter(id => published.has(id));
      }
      if (filterMetrics && candidateMetrics) {
        const rows = (await readStoreMetrics(ids)).filter(row => matchesStoreMetrics(row, metricFilter));
        candidateMetrics.push(...rows);
        ids = rows.map(row => row.id);
      }
      matching.push(...ids);
    }
    if (!matching.length) return { data: [], total: 0 };
    where.id = { in: matching };
  }
  const [stores, total] = await Promise.all([
    prisma.store.findMany({
      where,
      ...(needsCompleteInventory ? {} : { skip, take: pageSize }),
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      include: {
        ownerUser: true,
        defaultPickupAddress: true,
        savedAddresses: { where: { type: "PICKUP" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
        checkoutCertification: true,
        storefrontDocument: { select: { storePublicReference: true, indexedAt: true, publishedOfferCount: true, publicStatus: true } },
      },
    }),
    prisma.store.count({ where }),
  ]);

  const now = new Date();
  const storeIds = stores.map((store) => store.id);
  const [sellerIdentities, activeOperationalPolicy, commissionPlans, currentGlobalPolicyRevision, products, publicIds] = await Promise.all([
    storeIds.length > 0 && prisma.storeSellerLegalIdentity?.findMany
      ? prisma.storeSellerLegalIdentity.findMany({
          where: {
            storeId: { in: storeIds },
            status: "APPROVED",
            effectiveFrom: { lte: now },
            OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
          },
          select: { storeId: true },
        })
      : Promise.resolve(null),
    prisma.storeOrderOperationalPolicy?.findFirst
      ? prisma.storeOrderOperationalPolicy.findFirst({
          where: {
            status: "ACTIVE",
            effectiveFrom: { lte: now },
            OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
          },
          select: { id: true },
        })
      : Promise.resolve(undefined),
    getStoreCommissionReadinessBatch(storeIds, prisma, now),
    getGlobalCommercePolicyRevision(prisma),
    readStoreOfferCounts(prisma, storeIds),
    readPublicStoreIds(prisma, storeIds),
  ]);
  const approvedIdentityStoreIds = new Set(
    (sellerIdentities ?? []).map((item) => item.storeId),
  );
  const mapped = stores.map((store) => {
    const pickup = selectStorePickupCandidate(store.id, store.defaultPickupAddress, store.savedAddresses);
    const agreement = commissionPlans.get(store.id);
    const { blockers: checkoutBlockers } = classifyCensusStore(store, {
      identity: approvedIdentityStoreIds.has(store.id),
      operationalPolicy: Boolean(activeOperationalPolicy),
      commission: agreement?.ready === true,
      commissionStatus: agreement?.status ?? "MISSING",
      globalRevision: currentGlobalPolicyRevision,
      offers: products.get(store.id) ?? noStoreOffers,
      discoverable: publicIds.has(store.id),
      now,
    });
    return {
      ...toAdminStoreListItem(store),
      isQaAcceptance: Boolean(store.isQaAcceptance),
      pickupReadiness: describeStoreCollectionEvidence(pickup),
      checkoutBlockers,
    };
  });
  // These are operator-facing read-only filters, not a change to payment,
  // publication, certification or any merchant account state.
  const filtered = mapped.filter(store =>
    (!missingDefaultPickup || !store.pickupReadiness.checkoutPickupConfigured)
    && (!checkoutBlocked || store.checkoutBlockers.length > 0));
  const pageRows = needsCompleteInventory ? filtered.slice(skip, skip + pageSize) : filtered;
  // Reuse filtered metrics or read only the displayed page. Count distinct canonical
  // products (not variant offers), live marketplace orders, and seller reviews.
  const metrics = candidateMetrics ?? await readStoreMetrics(pageRows.map(row => row.id));
  const byId = new Map(metrics.map(row => [row.id, row]));
  return {
    data: pageRows.map(store => ({ ...store, productCount: byId.get(store.id)?.productCount ?? 0,
      marketplaceOrderCount: byId.get(store.id)?.marketplaceOrderCount ?? 0,
      sellerRatingAverage: byId.get(store.id)?.sellerRatingAverage ?? null, sellerRatingCount: byId.get(store.id)?.sellerRatingCount ?? 0 })),
    total: needsCompleteInventory ? filtered.length : total,
  };
}

// ─── Detail ───────────────────────────────────────────────────────────────────

export async function getStoreDetail(id: string) {
  const store = await prisma.store.findUnique({
    where: { id },
    include: {
      ownerUser: { include: { storeProfile: true, _count: { select: { ownedStores: true } } } },
      defaultPickupAddress: true,
      savedAddresses: { where: { type: "PICKUP" } },
    },
  });
  if (!store) return null;

  const orderCount = await prisma.order.count({ where: { storeId: id } });

  return {
    id: store.id,
    name: store.name,
    slug: store.slug,
    status: store.status,
    featured: store.featured,
    recommendedRank: store.recommendedRank,
    commerceReadinessRevision: store.commerceReadinessRevision,
    contactName: store.contactName,
    contactEmail: store.contactEmail,
    contactPhone: store.contactPhone,
    operatingHours: parseStoreOperatingHours(store.operatingHours),
    addressLine1: store.addressLine1,
    addressLine2: store.addressLine2,
    city: store.city,
    province: store.province,
    postalCode: store.postalCode,
    country: store.country,
    createdAt: store.createdAt,
    updatedAt: store.updatedAt,
    orderCount,
    defaultPickupAddressId: store.defaultPickupAddressId,
    pickupReadiness: describeStoreCollectionEvidence(
      selectStorePickupCandidate(store.id, store.defaultPickupAddress, store.savedAddresses),
    ),
    ownerUser: store.ownerUser
      ? {
          id: store.ownerUser.id,
          email: store.ownerUser.email,
          name: store.ownerUser.name,
          phone: store.ownerUser.phone,
          status: store.ownerUser.status,
          emailVerifiedAt: store.ownerUser.emailVerifiedAt,
          createdAt: store.ownerUser.createdAt,
          storeProfile: store.ownerUser._count.ownedStores === 1 && store.ownerUser.storeProfile ? {
            storeName: store.ownerUser.storeProfile.storeName,
            contactPerson: store.ownerUser.storeProfile.contactPerson,
            businessPhone: store.ownerUser.storeProfile.businessPhone,
            businessEmail: store.ownerUser.storeProfile.businessEmail,
            status: store.ownerUser.storeProfile.status,
          } : null,
        }
      : null,
  };
}

// ─── Update ───────────────────────────────────────────────────────────────────

export interface AdminUpdateStoreInput {
  expectedContactVersion?: string;
  expectedHoursVersion?: string;
  name?: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  operatingHours?: StoreOperatingHours;
}

export async function adminUpdateStore(
  id: string,
  input: AdminUpdateStoreInput
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${id} FOR UPDATE`);
    const prior = await tx.store.findUniqueOrThrow({ where: { id } });
    if ((input.expectedContactVersion && input.expectedContactVersion !== storeEditVersion(prior, "contacts")) ||
        (input.expectedHoursVersion && input.expectedHoursVersion !== storeEditVersion(prior, "hours"))) {
      throw new StoreEditConflict();
    }
    const normalize = (value: string | null | undefined) => (value ?? "").trim();
    const contactFields = ["name", "contactName", "contactEmail", "contactPhone", "addressLine1", "addressLine2", "city", "province", "postalCode"] as const;
    const changed = contactFields.some(key => input[key] !== undefined && normalize(input[key]) !== normalize(prior[key])) ||
      (input.operatingHours !== undefined && JSON.stringify(input.operatingHours) !== JSON.stringify(parseStoreOperatingHours(prior.operatingHours)));
    if (!changed) return prior;
    // Account approval still supports legacy single-store contacts. Mirror
    // changed fields so clearing a number cannot revive it via that fallback.
    const legacy = {
      ...(input.name !== undefined && input.name !== prior.name && { storeName: input.name }),
      ...(input.contactName !== undefined && normalize(input.contactName) !== normalize(prior.contactName) && { contactPerson: input.contactName || null }),
      ...(input.contactEmail !== undefined && normalize(input.contactEmail) !== normalize(prior.contactEmail) && { businessEmail: input.contactEmail || null }),
      ...(input.contactPhone !== undefined && normalize(input.contactPhone) !== normalize(prior.contactPhone) && { businessPhone: input.contactPhone || null }),
    };
    if (prior.ownerUserId && Object.keys(legacy).length) {
      await tx.storeProfile.updateMany({
        where: { userId: prior.ownerUserId, user: { ownedStores: { none: { id: { not: id } } } } },
        data: legacy,
      });
    }
    const updated = await tx.store.update({
      where: { id },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.contactName !== undefined && { contactName: input.contactName || null }),
        ...(input.contactEmail !== undefined && { contactEmail: input.contactEmail || null }),
        ...(input.contactPhone !== undefined && { contactPhone: input.contactPhone || null }),
        ...(input.addressLine1 !== undefined && { addressLine1: input.addressLine1 || null }),
        ...(input.addressLine2 !== undefined && { addressLine2: input.addressLine2 || null }),
        ...(input.city !== undefined && { city: input.city || null }),
        ...(input.province !== undefined && { province: input.province || null }),
        ...(input.postalCode !== undefined && { postalCode: input.postalCode || null }),
        ...(input.operatingHours !== undefined && { operatingHours: input.operatingHours as Prisma.InputJsonValue }),
        commerceReadinessRevision: { increment: 1 },
      },
    });
    await rebuildStorefrontStoreDocument(id, tx);
    return updated;
  });
}

export class StoreActivationReadinessError extends Error {
  constructor(readonly blockers: readonly string[], message?: string) {
    super(
      message ??
        `Business account approval is blocked until owner verification and business contact checks pass: ${blockers.join(", ")}.`,
    );
    this.name = "StoreActivationReadinessError";
  }
}

export class StoreStatusConflict extends Error {
  constructor() { super("The store changed since you opened it. Refresh and review the latest details."); }
}

export async function setStoreStatus(
  id: string,
  status: StoreStatus,
  audit?: { actorUserId: string; reason?: string; expectedStatus?: StoreStatus; expectedUpdatedAt?: string; ownerSnapshot?: StoreOwnerReviewSnapshot },
) {
  // Status, visibility and the audit reason must commit together cleanly.
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${id} FOR UPDATE`);
    if (audit?.ownerSnapshot) await assertStoreOwnerReviewSnapshot(tx, id, audit.actorUserId, audit.ownerSnapshot);
    const before = await tx.store.findUnique({
      where: { id },
      select: {
        name: true,
        status: true,
        updatedAt: true,
        contactEmail: true,
        contactPhone: true,
        ownerUser: {
          select: {
            id: true,
            status: true,
            emailVerifiedAt: true,
            _count: { select: { ownedStores: true } },
            storeProfile: {
              select: {
                businessEmail: true,
                businessPhone: true,
              },
            },
          },
        },
      },
    });
    if (!before) {
      throw new StoreActivationReadinessError(["STORE_NOT_FOUND"]);
    }

    if (audit?.actorUserId) {
      const actor = await tx.user.findUnique({
        where: { id: audit.actorUserId },
        select: { role: true, status: true },
      });
      if (!actor || actor.status !== "ACTIVE" || !["ADMIN", "SUPER_ADMIN"].includes(actor.role)) {
        throw new StoreActivationReadinessError(["ADMIN_AUTHORIZATION_REQUIRED"]);
      }
    }

    if ((audit?.expectedStatus && before.status !== audit.expectedStatus) ||
        (audit?.expectedUpdatedAt && before.updatedAt.toISOString() !== audit.expectedUpdatedAt)) {
      throw new StoreStatusConflict();
    }
    if (status === "ACTIVE") {
      const blockers = accountApprovalBlockers(before);
      if (blockers.length) {
        throw new StoreActivationReadinessError(blockers, blockers.map(code => accountRemedies[code]).join(" "));
      }
    }

    const updated = await tx.store.update({
      where: { id },
      data: { status, ...(status !== "ACTIVE" ? { featured: false } : {}) },
    });
    await rebuildStorefrontStoreDocument(id, tx);
    if (audit) {
      await tx.adminActivityLog.create({
        data: {
          actorUserId: audit.actorUserId,
          action: "STATUS_CHANGE",
          entityType: "Store",
          entityId: id,
          message: `Changed store "${before.name}" status from ${before.status} to ${status}`,
          metadata: { from: before.status, to: status, reason: audit.reason?.trim() ?? null },
        },
      });
    }
    return updated;
  });
}

/** Organic editorial recommendations are not a paid advertising placement, nor
 * a publication bypass. The storefront read still requires current certification. */
export async function setStoreRecommendation(actorUserId: string, id: string, rank: number | null) {
  if (rank !== null && (!Number.isInteger(rank) || rank < 1 || rank > 10000)) throw new Error("Recommendation rank must be 1–10000.");
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${id} FOR UPDATE`);
    const existing = await tx.store.findUnique({ where: { id }, select: { id: true, status: true, isQaAcceptance: true, recommendedRank: true } });
    if (!existing || existing.isQaAcceptance || (rank !== null && existing.status !== "ACTIVE")) {
      throw new Error("Only an active, non-QA store can receive a recommendation.");
    }
    const updated = await tx.store.update({ where: { id }, data: { recommendedRank: rank }, select: { id: true, recommendedRank: true } });
    await tx.adminActivityLog.create({ data: {
      actorUserId, action: "UPDATE", entityType: "Store", entityId: id,
      message: "Updated organic storefront recommendation.",
      metadata: { previousRank: existing.recommendedRank, recommendedRank: rank },
    } });
    return updated;
  });
}

export async function setStoreFeatured(id: string, featured: boolean) {
  if (featured) {
    // The legacy admin flag cannot bypass paid campaign validation.
    await enforceGovernedModuleOrFallback(
      () => resolveAdvertisingGovernedReady(),
      () => assertAdvertisingProductionReady("SPONSORED_SERVING"),
    );
    const now = new Date();
    const eligible = await prisma.advertisingCampaignVersion.findFirst({
      where: {
        sponsoredObjectType: "STORE",
        sponsoredStoreId: id,
        status: "ACTIVE",
        startsAt: { lte: now },
        endsAt: { gt: now },
        campaign: { storeId: id, status: "ACTIVE", store: { status: "ACTIVE" } },
        fundingAllocations: {
          some: { storeId: id, status: { in: ["FUNDED", "PARTIALLY_SPENT"] }, remainingAmount: { gt: 0 } },
        },
      },
      select: { id: true },
    });
    if (!eligible) throw new Error("A current, active, funded store advertising campaign is required before featuring this store.");
  }
  return prisma.store.update({ where: { id }, data: { featured } });
}

// ─── Dashboard aggregates ─────────────────────────────────────────────────────

export interface AdminDashboardStats {
  totalUsers: number;
  totalStores: number;
  pendingStores: number;
  activeStores: number;
  customerCount: number;
  storeUserCount: number;
}

export async function getAdminDashboardStats(): Promise<AdminDashboardStats> {
  const [
    totalUsers,
    totalStores,
    pendingStores,
    activeStores,
    customerCount,
    storeUserCount,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.store.count(),
    prisma.store.count({ where: { status: "PENDING" } }),
    prisma.store.count({ where: { status: "ACTIVE" } }),
    prisma.user.count({ where: { role: "CUSTOMER" } }),
    prisma.user.count({ where: { role: "STORE" } }),
  ]);

  return {
    totalUsers,
    totalStores,
    pendingStores,
    activeStores,
    customerCount,
    storeUserCount,
  };
}
