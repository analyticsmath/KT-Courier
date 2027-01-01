import { pickEffectiveActivePackageVersion } from "@/lib/marketplace-checkout/effective-packaging";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { classifyTrustedMarketplaceParcel, type ParcelSourceLine, type TrustedPackageVersion } from "@/lib/marketplace-checkout/parcel-classification";
import { listTrustedPackageVersionsSafely } from "@/lib/marketplace-checkout/parcel-configuration.service";
import { loadActiveParcelProfilesForProof } from "@/lib/admin/store-sellable-offer-proof";
import { listCatalogPackagingForOffers, PACKAGING_PREFIX } from "@/lib/services/catalog-packaging.service";

export type OfferPredicateCheck = Readonly<{
  code: string;
  label: string;
  passed: boolean;
  detail: string;
  repairHref?: string;
}>;

export type StoreOfferSellabilityDiagnostic = Readonly<{
  offerId: string;
  offerReference: string;
  offerVersion: number;
  storeSku: string;
  title: string;
  variantReference: string;
  variantTitle: string;
  offerStatus: string;
  publicationStatus: string;
  fulfilmentMode: string;
  inventoryTrackingMode: string;
  productReviewHref: string;
  listingState: "UNPUBLISHED" | "REVIEW_PUBLICATION" | "NEEDS_REFRESH" | "CURRENT";
  sellableForCheckout: boolean;
  failedReasonCodes: readonly string[];
  checks: readonly OfferPredicateCheck[];
  packaging: Readonly<{
    declarationPresent: boolean;
    declarationRevision?: string;
    removalVersion?: number;
    measuredByAdmin?: boolean;
    editableMeasurements?: import("@/lib/catalog/package-fit").PackageMeasurements;
    requiresCustomPacking?: boolean;
    description?: string;
    declarationDimensionsCm: string | null;
    declarationWeightKg: string | null;
    declarationSubmittedAt: string | null;
    trustedPackageMatched: boolean;
    trustedPackageReason: string | null;
    trustedPackageVersion: number | null;
    trustedPackageStatus: string | null;
    trustedPackageAuthorityReference: string | null;
    isQaSyntheticAuthority: boolean;
    candidateTrustedVersions: readonly Readonly<{
      version: number;
      status: string;
      publicationVersion: string;
      authorityReference: string;
      effectiveFrom: string;
      effectiveTo: string | null;
      matchesOfferVersion: boolean;
    }>[];
  }>;
  repairLinks: readonly Readonly<{ label: string; href: string }>[];
}>;

export type StoreOfferDiagnosticsReport = Readonly<{
  storeId: string;
  storeName: string;
  isQaAcceptance: boolean;
  totalOffers: number;
  page: number;
  pageCount: number;
  sellableCount: number;
  packageLimits?: readonly { lengthCm: number; widthCm: number; heightCm: number; maximumWeightKg: number }[];
  trustedPackageLoadIssuesCount: number;
  offers: readonly StoreOfferSellabilityDiagnostic[];
}>;

type DiagnosticDb = Pick<Prisma.TransactionClient, "store" | "storeCatalogOffer">;

export async function diagnoseStoreOffersSellability(
  storeId: string,
  options?: Readonly<{
    db?: DiagnosticDb;
    now?: Date;
    page?: string | null;
    trustedPackageVersions?: TrustedPackageVersion[];
  }>,
): Promise<StoreOfferDiagnosticsReport | null> {
  const db = options?.db ?? prisma;
  const now = options?.now ?? new Date();
  const store = await db.store.findUnique({
    where: { id: storeId },
    select: { id: true, name: true, isQaAcceptance: true },
  });
  if (!store) return null;

  const size = 100;
  const where = { storeId: store.id, status: { not: "ARCHIVED" as const } };
  const totalOffers = await db.storeCatalogOffer.count({ where });
  const pageCount = Math.max(1, Math.ceil(totalOffers / size));
  const requested = Number(options?.page);
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(pageCount, requested) : 1;
  const [offers, profiles, loadedPackages] = await Promise.all([
    db.storeCatalogOffer.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { publicReference: "asc" }],
      skip: (page - 1) * size, take: size,
      include: {
        product: {
          include: {
            primaryCategory: { select: { status: true } },
            productTypeDefinition: { select: { status: true } },
            media: {
              where: { role: { not: "COMPLIANCE_DOCUMENT" } },
              include: {
                asset: {
                  select: {
                    status: true,
                    privacyInspectionPassed: true,
                    storageConfirmedAt: true,
                    validatedAt: true,
                  },
                },
              },
            },
          },
        },
        variant: { select: { publicReference: true, title: true, status: true } },
        currentPriceVersion: true,
        publicationSnapshots: {
          where: { status: "PUBLISHED", supersededAt: null },
          orderBy: { versionNumber: "desc" }, take: 1,
          select: {
            storefrontDocument: { select: { status: true, searchable: true, priceVersionId: true, storeId: true, offerId: true } },
          },
        },
        inventoryItem: {
          include: {
            levels: {
              include: { location: { select: { status: true } } },
            },
          },
        },
        modifierGroups: {
          include: {
            group: {
              include: {
                options: {
                  where: { status: "ACTIVE" },
                  orderBy: [{ displayOrder: "asc" }, { id: "asc" }],
                },
              },
            },
          },
        },
      },
    }),
    loadActiveParcelProfilesForProof(db as Prisma.TransactionClient, now),
    options?.trustedPackageVersions
      ? Promise.resolve({ versions: options.trustedPackageVersions, malformedKeys: [] as string[] })
      : listTrustedPackageVersionsSafely(),
  ]);

  const declarations = await listCatalogPackagingForOffers(store.id, offers.map(offer => offer.publicReference));
  const versions = loadedPackages.versions;
  const active = pickEffectiveActivePackageVersion(versions, now);
  const declByOfferRef = new Map(declarations.map((d) => [d.offerReference, d]));

  // A vendor edit invalidates the old approval even if the physical offer
  // revision has not changed. Retain stale candidates only for explanation.
  const currentVersions = versions.map(version => ({
    ...version,
    packages: version.packages.filter(entry => {
      if (entry.storeId !== store.id || !entry.authorityReference.startsWith(PACKAGING_PREFIX)) return true;
      const declaration = declByOfferRef.get(entry.offerReference);
      return Boolean(declaration && entry.authorityReference === PACKAGING_PREFIX + entry.offerReference + ":" + declaration.revision);
    }),
  }));
  const diagnostics: StoreOfferSellabilityDiagnostic[] = [];

  for (const offer of offers) {
    const checks: OfferPredicateCheck[] = [];
    const failedReasonCodes: string[] = [];
    const repairMap = new Map<string, { label: string; href: string }>();
    const addRepair = (label: string, href: string) => {
      if (!repairMap.has(href)) repairMap.set(href, { label, href });
    };
    const recordCheck = (check: OfferPredicateCheck) => {
      checks.push(check);
      if (!check.passed) {
        failedReasonCodes.push(check.code);
        if (check.repairHref) {
          addRepair(check.label, check.repairHref);
        }
      }
    };

    const offerAdminHref = `/admin/catalog/products/${encodeURIComponent(offer.productId)}`;
    const policyAdminHref = "/admin/marketplace-delivery-policy";

    const offerPublished = offer.status === "ACTIVE" && offer.publicationStatus === "PUBLISHED";
    recordCheck({
      code: "OFFER_NOT_ACTIVE_OR_UNPUBLISHED",
      label: "Offer active & published",
      passed: offerPublished,
      detail: offerPublished
        ? `Offer ${offer.publicReference} (rev ${offer.version}) is ACTIVE and PUBLISHED.`
        : `Offer status=${offer.status}, publicationStatus=${offer.publicationStatus} (requires ACTIVE + PUBLISHED).`,
      repairHref: offerAdminHref,
    });

    const productActive =
      offer.product.status === "ACTIVE" && offer.product.moderationStatus === "APPROVED";
    recordCheck({
      code: "PRODUCT_NOT_ACTIVE_OR_APPROVED",
      label: "Product active & approved",
      passed: productActive,
      detail: productActive
        ? `Product ${offer.product.publicReference} is ACTIVE & APPROVED.`
        : `Product status=${offer.product.status}, moderationStatus=${offer.product.moderationStatus}.`,
      repairHref: offerAdminHref,
    });

    const categoryAndTypeActive =
      offer.product.primaryCategory.status === "ACTIVE" &&
      offer.product.productTypeDefinition.status === "ACTIVE";
    recordCheck({
      code: "CATEGORY_OR_TYPE_INACTIVE",
      label: "Category & product type active",
      passed: categoryAndTypeActive,
      detail: categoryAndTypeActive
        ? "Category and product type are ACTIVE."
        : `Category=${offer.product.primaryCategory.status}, type=${offer.product.productTypeDefinition.status}.`,
    });

    const variantActive = offer.variant.status === "ACTIVE";
    recordCheck({
      code: "VARIANT_NOT_ACTIVE",
      label: "Variant active",
      passed: variantActive,
      detail: variantActive
        ? `Variant ${offer.variant.publicReference} is ACTIVE.`
        : `Variant ${offer.variant.publicReference} status is ${offer.variant.status} (must be ACTIVE).`,
      repairHref: offerAdminHref,
    });

    const pv = offer.currentPriceVersion;
    const currentActivePrice = pv && pv.offerId === offer.id && pv.id === offer.currentPriceVersionId &&
          pv.status === "ACTIVE" &&
          pv.currency === "ZAR" &&
          pv.amount.gt(0) &&
          pv.effectiveFrom <= now &&
          (pv.effectiveUntil === null || pv.effectiveUntil > now) ? pv : null;
    recordCheck({
      code: "ACTIVE_ZAR_PRICE_MISSING",
      label: "Current active ZAR price",
      passed: Boolean(currentActivePrice),
      detail: currentActivePrice
        ? `Active price ${currentActivePrice.publicReference}: R ${currentActivePrice.amount.toFixed(2)}.`
        : "No current effective ACTIVE ZAR > 0 price found on this offer.",
      repairHref: offerAdminHref,
    });

    const mediaItems = offer.product.media;
    const primaryReady = mediaItems.some(
      (m) =>
        m.role === "PRIMARY" &&
        m.variantId === null &&
        m.asset.status === "READY" &&
        m.asset.privacyInspectionPassed &&
        Boolean(m.asset.storageConfirmedAt) &&
        Boolean(m.asset.validatedAt),
    );
    const allMediaReady =
      mediaItems.length > 0 &&
      mediaItems.every(
        (m) =>
          m.asset.status === "READY" &&
          m.asset.privacyInspectionPassed &&
          Boolean(m.asset.storageConfirmedAt) &&
          Boolean(m.asset.validatedAt),
      );
    recordCheck({
      code: "PRIMARY_MEDIA_NOT_READY",
      label: "Primary & product media READY",
      passed: primaryReady && allMediaReady,
      detail:
        primaryReady && allMediaReady
          ? `${mediaItems.length} validated READY media asset(s) present.`
          : `Primary ready=${primaryReady}, all ready=${allMediaReady} (${mediaItems.length} item(s)).`,
      repairHref: offerAdminHref,
    });

    const modifierViolation = offer.modifierGroups.some((link) => {
      const min = Math.max(link.group.isRequired ? 1 : 0, link.group.minimumSelections);
      return min > 0 && (link.group.status !== "ACTIVE" || link.group.options.length === 0 || min > link.group.maximumSelections);
    });
    recordCheck({
      code: "MODIFIER_OPTIONS_MISSING",
      label: "Required modifier options",
      passed: !modifierViolation,
      detail: modifierViolation
        ? "A required modifier group is inactive, has no active options, or its minimum exceeds its maximum."
        : "All modifier constraints satisfied.",
    });

    const selectedModifierSelections = offer.modifierGroups
      .filter((link) => link.group.status === "ACTIVE")
      .flatMap((link) => {
        const min = Math.max(link.group.isRequired ? 1 : 0, link.group.minimumSelections);
        return min > 0 && link.group.options[0]
          ? [{ optionReference: link.group.options[0].publicReference, quantity: min }]
          : [];
      });

    const quantity = Math.max(1, Math.ceil(Number(offer.minimumQuantity)));
    const inventory = offer.inventoryItem;
    const bestLevel = (inventory?.levels ?? []).reduce((best, level) =>
      level.location.status === "ACTIVE" ? Math.max(best, level.available) : best, 0);
    const stockOk = inventory?.trackingMode === offer.inventoryTrackingMode &&
      (inventory.trackingMode !== "TRACKED" || bestLevel >= quantity);
    recordCheck({
      code: "INVENTORY_UNAVAILABLE",
      label: "Active inventory available",
      passed: stockOk,
      detail: !inventory || inventory.trackingMode !== offer.inventoryTrackingMode
        ? "Check the inventory record and tracking method for this offer."
        : inventory.trackingMode !== "TRACKED"
          ? `Tracking mode ${inventory.trackingMode} allows fulfilment.`
          : `Largest available balance at one active location is ${bestLevel}. Minimum required is ${quantity}.${stockOk ? "" : " Ask the seller to record stock under Catalog → Inventory."}`,
      repairHref: offerAdminHref,
    });

    const decl = declByOfferRef.get(offer.publicReference) ?? null;
    const candidateTrustedVersions = versions
      .flatMap((v) =>
        v.packages
          .filter((p) => p.storeId === store.id && p.offerReference === offer.publicReference)
          .map((p) => ({
            version: v.version,
            status: v.status,
            publicationVersion: p.publicationVersion,
            authorityReference: p.authorityReference,
            effectiveFrom: v.effectiveFrom,
            effectiveTo: v.effectiveTo,
            matchesOfferVersion: p.publicationVersion === String(offer.version),
          })),
      )
      .sort((a, b) => b.version - a.version);

    let trustedPackageMatched = offer.fulfilmentMode === "STORE_PICKUP";
    let trustedPackageReason: string | null =
      offer.fulfilmentMode === "STORE_PICKUP" ? "STORE_PICKUP" : null;
    let trustedPackageVersion: number | null = null;
    let trustedPackageStatus: string | null = null;
    let trustedPackageAuthorityReference: string | null = null;
    let isQaSyntheticAuthority = false;

    if (offer.fulfilmentMode !== "STORE_PICKUP") {
      const parcelLine: ParcelSourceLine = {
        offerReference: offer.publicReference,
        variantReference: offer.variant.publicReference,
        publicationVersion: String(offer.version),
        quantity,
        modifiers: selectedModifierSelections,
      };
      const classification = classifyTrustedMarketplaceParcel({
        storeId: store.id,
        storeIsQaAcceptance: store.isQaAcceptance,
        lines: [parcelLine],
        versions: currentVersions,
        profiles,
        now,
      });
      trustedPackageMatched =
        classification.status === "CLASSIFIED" && Boolean(classification.sizeClass);
      trustedPackageReason = classification.reason;
      trustedPackageVersion = classification.packageVersion;
      if (trustedPackageVersion !== null) {
        const matchedVer = currentVersions.find((v) => v.version === trustedPackageVersion);
        const matchedPkg = matchedVer?.packages.find(
          (p) =>
            p.storeId === store.id &&
            p.offerReference === offer.publicReference &&
            p.variantReference === offer.variant.publicReference && p.publicationVersion === String(offer.version) &&
            p.modifiers.length === selectedModifierSelections.length && p.modifiers.every(modifier =>
              selectedModifierSelections.some(selected => selected.optionReference === modifier.optionReference && selected.quantity === modifier.quantity)),
        );
        trustedPackageStatus = matchedVer?.status ?? null;
        trustedPackageAuthorityReference = matchedPkg?.authorityReference ?? null;
        isQaSyntheticAuthority = Boolean(
          matchedPkg?.qaScope?.qaAcceptanceOnly ||
            matchedPkg?.authorityReference.startsWith("qa-synthetic-pkg:"),
        );
      }

      const candidates = candidateTrustedVersions.filter(c => c.status !== "RETIRED");
      const current = candidates.filter(c => !c.effectiveTo || Date.parse(c.effectiveTo) > now.getTime());
      const pending = current.find(c => c.matchesOfferVersion &&
        (!c.authorityReference.startsWith(PACKAGING_PREFIX) ||
          c.authorityReference === PACKAGING_PREFIX + offer.publicReference + ":" + decl?.revision) && (c.status === "DRAFT" || c.status === "APPROVED"));
      const scheduled = current.find(c => c.matchesOfferVersion && c.status === "ACTIVE" && Date.parse(c.effectiveFrom) > now.getTime());
      const expired = !current.some(c => c.matchesOfferVersion) && candidates.find(c => c.matchesOfferVersion && c.effectiveTo && Date.parse(c.effectiveTo) <= now.getTime());
      const stale = current.find(c => c.status === "ACTIVE" && !c.matchesOfferVersion);
      const changedMeasurements = current.some(candidate => candidate.status === "ACTIVE" &&
        candidate.matchesOfferVersion && candidate.authorityReference.startsWith(PACKAGING_PREFIX) &&
        (!decl || candidate.authorityReference !== PACKAGING_PREFIX + offer.publicReference + ":" + decl.revision));
      const packagingCode = trustedPackageMatched
        ? "TRUSTED_PACKAGING_MATCHED"
        : expired ? "TRUSTED_PACKAGE_EXPIRED"
        : scheduled ? "TRUSTED_PACKAGE_SCHEDULED"
        : pending ? "TRUSTED_PACKAGE_PENDING_APPROVAL_OR_ACTIVATION"
        : changedMeasurements ? "VENDOR_MEASUREMENTS_CHANGED"
        : stale ? "TRUSTED_PACKAGE_PUBLICATION_VERSION_MISMATCH"
            : classification.status === "UNSUPPORTED"
              ? "PARCEL_PROFILE_LIMIT_EXCEEDED"
              : "TRUSTED_PACKAGE_MISSING";

      recordCheck({
        code: packagingCode,
        label: "Approved trusted delivery packaging",
        passed: trustedPackageMatched,
        detail: trustedPackageMatched
          ? `Classified via trusted packaging v${trustedPackageVersion} (${classification.reason}).`
          : expired ? `Packaging v${expired.version} for offer revision ${offer.version} expired at ${expired.effectiveTo}. Verify the current measurements and prepare a new version for review.`
          : scheduled ? `Packaging v${scheduled.version} starts at ${scheduled.effectiveFrom}.`
          : pending ? `Packaging v${pending.version} for offer revision ${offer.version} awaits ${pending.status === "DRAFT" ? "approval" : "activation"}.`
          : changedMeasurements ? "The package measurements have changed. Review the latest vendor submission."
          : stale ? `Approved trusted packaging exists but binds to offer revision ${stale.publicationVersion} while offer is now version ${offer.version}. (${classification.reason})`
              : decl
                ? `Vendor declaration exists (${decl.lengthCm}x${decl.widthCm}x${decl.heightCm} cm, ${decl.weightKg} kg), awaiting admin TrustedPackageVersion promotion/approval (${classification.reason}).`
                : `No vendor packaging declaration or approved TrustedPackageVersion found (${classification.reason}).`,
        repairHref: decl ? policyAdminHref : offerAdminHref,
      });
    } else {
      recordCheck({
        code: "STORE_PICKUP_NO_PARCEL",
        label: "Store pickup fulfilment",
        passed: true,
        detail: "STORE_PICKUP offer does not require courier parcel packaging.",
      });
    }

    const publications = offer.publicationSnapshots ?? [];
    const document = publications[0]?.storefrontDocument;
    const currentListing = document?.status === "ACTIVE" && document.searchable &&
      document.offerId === offer.id && document.storeId === store.id &&
      document.priceVersionId === offer.currentPriceVersionId;
    diagnostics.push(
      Object.freeze({
        offerId: offer.id,
        offerReference: offer.publicReference,
        offerVersion: offer.version,
        storeSku: offer.storeSku,
        title: offer.merchantTitle?.trim() || offer.product.title,
        variantReference: offer.variant.publicReference,
        variantTitle: offer.variant.title,
        offerStatus: offer.status,
        publicationStatus: offer.publicationStatus,
        fulfilmentMode: offer.fulfilmentMode,
        inventoryTrackingMode: offer.inventoryTrackingMode,
        productReviewHref: offerAdminHref,
        listingState: !offerPublished ? "UNPUBLISHED" : publications.length !== 1 ? "REVIEW_PUBLICATION"
          : currentListing ? "CURRENT" : "NEEDS_REFRESH",
        sellableForCheckout: failedReasonCodes.length === 0,
        failedReasonCodes: Object.freeze(failedReasonCodes),
        checks: Object.freeze(checks),
        packaging: Object.freeze({
          declarationPresent: Boolean(decl),
          ...(decl && !store.isQaAcceptance && offer.fulfilmentMode !== "STORE_PICKUP" &&
            !active?.packages.some(p => p.storeId === store.id && p.offerReference === offer.publicReference &&
              !p.modifiers.length && (p.qaScope || !p.authorityReference.startsWith(PACKAGING_PREFIX + offer.publicReference + ":")))
            ? { removalVersion: active?.version ?? 0 } : {}),
          requiresCustomPacking: quantity > 1 || selectedModifierSelections.length > 0 || modifierViolation,
          ...(decl ? { declarationRevision: decl.revision, measuredByAdmin: decl.source === "SUPER_ADMIN", description: decl.description } : {}),
          ...(decl?.source === "SUPER_ADMIN" && trustedPackageMatched &&
            trustedPackageAuthorityReference === PACKAGING_PREFIX + offer.publicReference + ":" + decl.revision
            ? { editableMeasurements: { lengthCm: decl.lengthCm, widthCm: decl.widthCm, heightCm: decl.heightCm, weightKg: decl.weightKg } }
            : {}),
          declarationDimensionsCm: decl
            ? `${decl.lengthCm} × ${decl.widthCm} × ${decl.heightCm}`
            : null,
          declarationWeightKg: decl ? String(decl.weightKg) : null,
          declarationSubmittedAt: decl?.submittedAt ?? null,
          trustedPackageMatched,
          trustedPackageReason,
          trustedPackageVersion,
          trustedPackageStatus,
          trustedPackageAuthorityReference,
          isQaSyntheticAuthority,
          candidateTrustedVersions: Object.freeze(candidateTrustedVersions),
        }),
        repairLinks: Object.freeze([...repairMap.values()]),
      }),
    );
  }

  return Object.freeze({
    storeId: store.id,
    storeName: store.name,
    isQaAcceptance: store.isQaAcceptance,
    totalOffers, page, pageCount, packageLimits: profiles,
    sellableCount: diagnostics.filter((d) => d.sellableForCheckout).length,
    trustedPackageLoadIssuesCount: loadedPackages.malformedKeys.length,
    offers: Object.freeze(diagnostics),
  });
}
