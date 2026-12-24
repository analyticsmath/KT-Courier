import type { Prisma } from "@prisma/client";
import { readPublicStoreIds } from "@/lib/storefront/sql-store-publication";
import { prisma } from "@/lib/db/prisma";
import { inspectStoreCertificationReview, storeCertificationReviewSelect } from "./store-certification-review";

export type StorefrontEligibilityDiagnostic = Readonly<{
  totalStores: number;
  activeDbStores: number;
  nonQaActiveStores: number;
  publiclyCertifiedActiveStores: number;
  publicProductDocumentsActive: number;
  blockingReasons: Readonly<{
    missingCertification: number;
    certificationNotApproved: number;
    certificationSelfApproved: number;
    certificationExpired: number;
    projectionMissingOrInactive: number;
    zeroPublishedOffers: number;
    excludedByPublicQuery: number;
  }>;
  sampleStores: ReadonlyArray<
    Readonly<{
      storeId: string;
      slug: string;
      status: string;
      reasons: readonly string[];
    }>
  >;
  summary: string;
}>;

export async function diagnoseStorefrontProjectionEligibility(
  db: unknown = prisma,
  now = new Date(),
): Promise<StorefrontEligibilityDiagnostic | null> {
  const client = db as Pick<Prisma.TransactionClient, "$queryRaw"> & {
    store?: {
      findMany?: (args: unknown) => Promise<
        Array<{
          id: string;
          slug: string;
          status: string;
          isQaAcceptance: boolean;
          _count: { catalogOffers: number };
          checkoutCertification?: {
            status: string;
            preparedByUserId: string;
            approvedByUserId: string | null;
            approvedAt: Date | null;
            expiresAt: Date;
          } | null;
          storefrontDocument?: {
            publicStatus: string;
            publishedOfferCount: number;
          } | null;
        }>
      >;
    };
    storefrontProductDocument?: {
      count?: (args: unknown) => Promise<number>;
    };
  };

  if (typeof client?.store?.findMany !== "function") {
    return null;
  }

  let stores;
  try {
    stores = await client.store.findMany({
      select: {
        id: true,
        slug: true,
        status: true,
        isQaAcceptance: true,
        // Count source offers even for stores without an active directory listing.
        // Match the publishedOffer predicate used by the store readiness census.
        _count: {
          select: { catalogOffers: { where: { status: "ACTIVE", publicationStatus: "PUBLISHED" } } },
        },
        checkoutCertification: {
          select: storeCertificationReviewSelect,
        },
        storefrontDocument: {
          select: {
            publicStatus: true,
            publishedOfferCount: true,
          },
        },
      } satisfies Prisma.StoreSelect,
      orderBy: { id: "asc" },
    });
  } catch {
    return null;
  }

  if (!Array.isArray(stores)) {
    return null;
  }

  // Report unavailable diagnostics separately from a confirmed empty directory.
  const candidates = stores.filter(s => s.status === "ACTIVE" && !s.isQaAcceptance &&
    s.storefrontDocument?.publicStatus === "ACTIVE" && s.checkoutCertification).map(s => s.id);
  const visible = await readPublicStoreIds(client, candidates).catch(() => null);
  if (!visible) return null;
  let excludedByPublicQuery = 0;
  let activeDbStores = 0;
  let nonQaActiveStores = 0;
  const publiclyCertifiedStoreIds: string[] = [];
  let missingCertification = 0;
  let certificationNotApproved = 0;
  let certificationSelfApproved = 0;
  let certificationExpired = 0;
  let projectionMissingOrInactive = 0;
  let zeroPublishedOffers = 0;

  const sampleStores: Array<{
    storeId: string;
    slug: string;
    status: string;
    reasons: readonly string[];
  }> = [];

  for (const store of stores) {
    if (store.status !== "ACTIVE") continue;
    activeDbStores += 1;
    if (store.isQaAcceptance) continue;
    nonQaActiveStores += 1;

    const reasons: string[] = [];
    const cert = store.checkoutCertification ?? null;
    const doc = store.storefrontDocument ?? null;

    if (!cert) {
      missingCertification += 1;
      reasons.push("MISSING_CHECKOUT_CERTIFICATION");
    } else {
      const review = inspectStoreCertificationReview(cert, now);
      if (!review.approved) {
        certificationNotApproved += 1;
        reasons.push(cert.status === "APPROVED" ? "CERTIFICATION_APPROVAL_TIME_INVALID" : `CERTIFICATION_${cert.status || "UNAPPROVED"}`);
      }
      if (!review.independent) {
        certificationSelfApproved += 1;
        reasons.push("CERTIFICATION_INDEPENDENT_APPROVER_MISSING");
      }
      if (!review.current) {
        certificationExpired += 1;
        reasons.push("CERTIFICATION_EXPIRED");
      }
    }

    if (!doc || doc.publicStatus !== "ACTIVE") {
      projectionMissingOrInactive += 1;
      reasons.push(
        doc ? `PROJECTION_${doc.publicStatus}` : "PROJECTION_MISSING",
      );
    } else if (doc.publishedOfferCount <= 0 && store._count.catalogOffers > 0) {
      projectionMissingOrInactive += 1;
      reasons.push("PROJECTION_HAS_NO_CURRENT_OFFERS");
    }
    if (store._count.catalogOffers === 0) {
      zeroPublishedOffers += 1;
      reasons.push("ZERO_PUBLISHED_OFFERS");
    }

    if (!reasons.length && !visible.has(store.id)) {
      excludedByPublicQuery++;
      reasons.push("PUBLIC_CHECKOUT_EVIDENCE_CHANGED");
    }
    if (reasons.length === 0) {
      publiclyCertifiedStoreIds.push(store.id);
    } else if (sampleStores.length < 10) {
      sampleStores.push({
        storeId: store.id,
        slug: store.slug,
        status: store.status,
        reasons,
      });
    }
  }

  const publiclyCertifiedActiveStores = publiclyCertifiedStoreIds.length;
  const publicProductDocumentsActive = publiclyCertifiedActiveStores > 0 && typeof client.storefrontProductDocument?.count === "function"
    ? await client.storefrontProductDocument.count({ where: { status: "ACTIVE", searchable: true, storeId: { in: publiclyCertifiedStoreIds } } }).catch(() => null)
    : 0;

  if (publicProductDocumentsActive === null) return null;
  const summary =
    nonQaActiveStores === publiclyCertifiedActiveStores
      ? `${publiclyCertifiedActiveStores}/${nonQaActiveStores} non-QA active stores are publicly certified and projected.`
      : `${nonQaActiveStores} active non-QA DB stores vs ${publiclyCertifiedActiveStores} publicly certified stores: ${missingCertification} without a checkout certificate, ${certificationNotApproved} pending/unapproved certification, ${certificationSelfApproved} missing independent approval, ${certificationExpired} expired certification, ${projectionMissingOrInactive} missing, inactive or empty directory listings, ${zeroPublishedOffers} with no published catalogue offers across all active non-QA stores, ${excludedByPublicQuery} excluded by current checkout evidence. A store may have several issues.`;

  return Object.freeze({
    totalStores: stores.length,
    activeDbStores,
    nonQaActiveStores,
    publiclyCertifiedActiveStores,
    publicProductDocumentsActive,
    blockingReasons: Object.freeze({
      missingCertification,
      certificationNotApproved,
      certificationSelfApproved,
      certificationExpired,
      projectionMissingOrInactive,
      zeroPublishedOffers,
      excludedByPublicQuery,
    }),
    sampleStores,
    summary,
  });
}
