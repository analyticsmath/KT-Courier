import { prisma } from "@/lib/db/prisma";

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
  const client = db as {
    store?: {
      findMany?: (args: unknown) => Promise<
        Array<{
          id: string;
          slug: string;
          status: string;
          isQaAcceptance: boolean;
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
        checkoutCertification: {
          select: {
            status: true,
            preparedByUserId: true,
            approvedByUserId: true,
            approvedAt: true,
            expiresAt: true,
          },
        },
        storefrontDocument: {
          select: {
            publicStatus: true,
            publishedOfferCount: true,
          },
        },
      },
      orderBy: { id: "asc" },
    });
  } catch {
    return null;
  }

  if (!Array.isArray(stores)) {
    return null;
  }

  const publicProductDocumentsActive =
    typeof client.storefrontProductDocument?.count === "function"
      ? await client.storefrontProductDocument
          .count({
            where: {
              publicStatus: "ACTIVE",
              store: {
                status: "ACTIVE",
                isQaAcceptance: false,
                checkoutCertification: {
                  is: {
                    status: "APPROVED",
                    approvedAt: { not: null },
                    expiresAt: { gt: now },
                  },
                },
                storefrontDocument: {
                  is: { publicStatus: "ACTIVE" },
                },
              },
            },
          })
          .catch(() => 0)
      : 0;

  let activeDbStores = 0;
  let nonQaActiveStores = 0;
  let publiclyCertifiedActiveStores = 0;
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
      if (cert.status !== "APPROVED" || !cert.approvedAt) {
        certificationNotApproved += 1;
        reasons.push(`CERTIFICATION_${cert.status || "UNAPPROVED"}`);
      }
      if (
        !cert.approvedByUserId ||
        cert.approvedByUserId === cert.preparedByUserId
      ) {
        certificationSelfApproved += 1;
        reasons.push("CERTIFICATION_INDEPENDENT_APPROVER_MISSING");
      }
      if (new Date(cert.expiresAt) <= now) {
        certificationExpired += 1;
        reasons.push("CERTIFICATION_EXPIRED");
      }
    }

    if (!doc || doc.publicStatus !== "ACTIVE") {
      projectionMissingOrInactive += 1;
      reasons.push(
        doc ? `PROJECTION_${doc.publicStatus}` : "PROJECTION_MISSING",
      );
    } else if ((doc.publishedOfferCount ?? 0) <= 0) {
      zeroPublishedOffers += 1;
      reasons.push("ZERO_PUBLISHED_OFFERS");
    }

    if (reasons.length === 0) {
      publiclyCertifiedActiveStores += 1;
    } else if (sampleStores.length < 10) {
      sampleStores.push({
        storeId: store.id,
        slug: store.slug,
        status: store.status,
        reasons,
      });
    }
  }

  const summary =
    nonQaActiveStores === publiclyCertifiedActiveStores
      ? `${publiclyCertifiedActiveStores}/${nonQaActiveStores} non-QA active stores are publicly certified and projected.`
      : `${nonQaActiveStores} active non-QA DB stores vs ${publiclyCertifiedActiveStores} publicly certified stores: ${missingCertification} missing StoreCheckoutCertification, ${certificationNotApproved} pending/unapproved certification, ${certificationExpired} expired certification, ${projectionMissingOrInactive} missing/inactive StorefrontStoreDocument, ${zeroPublishedOffers} with zero published offers.`;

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
    }),
    sampleStores,
    summary,
  });
}
