import { randomUUID } from "node:crypto";
import { CatalogPackagingSchema } from "@/lib/validation/catalog-packaging";
import { packageFitsLimits } from "@/lib/catalog/package-fit";
import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { packagingPeriodEnded, pickEffectiveActivePackageVersion } from "./effective-packaging";
export { pickEffectiveActivePackageVersion } from "./effective-packaging";
import { validateQaPackageReview } from "@/lib/qa-acceptance/package-review";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PlatformError } from "@/lib/client-platform/contracts";
import { publicParcelProfiles } from "@/lib/commercial/parcel-profiles";
import { classifyTrustedMarketplaceParcel, TrustedPackageVersionSchema, type TrustedPackageVersion } from "./parcel-classification";
import { bumpStoreCommerceReadinessRevision } from "@/lib/admin/commerce-readiness-revision";

import { findCatalogPackagingDeclaration, PACKAGING_PREFIX } from "@/lib/services/catalog-packaging.service";

const prefix = "production_marketplace_trusted_packages_v";
export const TrustedPackageDraftSchema = z.object({ packages: TrustedPackageVersionSchema.shape.packages, bundles: TrustedPackageVersionSchema.shape.bundles, effectiveFrom: TrustedPackageVersionSchema.shape.effectiveFrom, effectiveTo: TrustedPackageVersionSchema.shape.effectiveTo, expectedVersion: z.number().int().nonnegative(), reason: z.string().trim().min(10).max(500) }).strict().superRefine((value, ctx) => {
    // Match the persisted version schema at the *write* boundary. Otherwise a
    // syntactically valid draft can save duplicate measurements that the read
    // schema rejects, taking down all packaging/marketplace quote lookups.
    const version = TrustedPackageVersionSchema.safeParse({
      packages: value.packages, bundles: value.bundles,
      effectiveFrom: value.effectiveFrom, effectiveTo: value.effectiveTo,
      version: value.expectedVersion + 1, status: "DRAFT",
      createdByUserId: "preflight-author", approvedByUserId: null, approvedAt: null,
    });
    if (!version.success) for (const issue of version.error.issues)
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  });
export const TrustedPackageActionSchema = z.object({ version: z.number().int().positive(), expectedUpdatedAt: z.iso.datetime(), action: z.enum(["APPROVE", "APPROVE_AND_ACTIVATE", "ACTIVATE", "RETIRE"]), reason: z.string().trim().min(10).max(500) }).strict();

export type TrustedPackageVersionRecord = TrustedPackageVersion & { updatedAt: string };

export async function listTrustedPackageVersionsSafely(): Promise<{
  versions: TrustedPackageVersionRecord[];
  malformedKeys: string[];
}> {
  const rows = await prisma.systemSetting.findMany({ where: { key: { startsWith: prefix } }, orderBy: { createdAt: "desc" } });
  const versions: TrustedPackageVersionRecord[] = [];
  const malformedKeys: string[] = [];
  for (const row of rows) {
    const parsed = TrustedPackageVersionSchema.safeParse(row.value);
    if (parsed.success) {
      versions.push({ ...parsed.data, updatedAt: row.updatedAt.toISOString() });
    } else {
      malformedKeys.push(row.key);
    }
  }
  return { versions, malformedKeys };
}

export async function listTrustedPackageVersions() {
  const { versions } = await listTrustedPackageVersionsSafely();
  return versions;
}

export async function saveTrustedPackageVersion(actorId: string, input: z.infer<typeof TrustedPackageDraftSchema>) {
  const data = TrustedPackageDraftSchema.parse(input);
  return prisma.$transaction(tx => savePackageInTx(tx, actorId, data));
}

async function savePackageInTx(tx: Prisma.TransactionClient, actorId: string,
  data: z.infer<typeof TrustedPackageDraftSchema>, onlyNewEntry?: TrustedPackageVersion["packages"][number]) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`;
    if (packagingPeriodEnded(data.effectiveTo, Date.now())) {
      throw new PlatformError("PACKAGE_PERIOD_ENDED", "The packaging end date must be in the future. Check the UTC dates.", 422);
    }
    const rows = await tx.systemSetting.findMany({ where: { key: { startsWith: prefix } } });
    let latest = 0;
    for (const row of rows) {
      const parsedRow = TrustedPackageVersionSchema.safeParse(row.value);
      if (parsedRow.success && parsedRow.data.version > latest) {
        latest = parsedRow.data.version;
      } else if (!parsedRow.success) {
        const suffixMatch = /(\d+)$/.exec(row.key);
        if (suffixMatch) latest = Math.max(latest, Number(suffixMatch[1]));
      }
    }
    if (latest !== data.expectedVersion) throw new PlatformError("VERSION_CONFLICT", "Trusted packaging changed. Refresh before saving.", 409);
    // An inline approval copies the existing active snapshot inside this lock.
    // Only the reviewed unit is new. Unrelated archived offers cannot block it.
    for (const entry of onlyNewEntry ? [onlyNewEntry] : [...data.packages, ...(data.bundles ?? []).flatMap(bundle => bundle.lines.map(line => ({...line, storeId: bundle.storeId, qaScope: undefined})))]) {
      const source = await tx.storeCatalogOffer.findUnique({ where: { publicReference: entry.offerReference }, include: { store: { select: { isQaAcceptance: true } }, variant: true, publicationSnapshots: { where: { status: "PUBLISHED" }, orderBy: { versionNumber: "desc" }, take: 1 } } });
      // Checkout records the offer revision as publicationVersion. Snapshot
      // publication IDs use a separate namespace and cannot be compared to it.
      if (!source || source.status !== "ACTIVE" || source.publicationStatus !== "PUBLISHED" || String(source.version) !== entry.publicationVersion || source.storeId !== entry.storeId || source.variant.publicReference !== entry.variantReference || source.publicationSnapshots.length !== 1) throw new PlatformError("PACKAGE_SOURCE_INVALID", "Packaging must identify the actual published store offer, variant and current revision.", 422);
      const isQaEntry = Boolean(entry.qaScope?.qaAcceptanceOnly) || ("authorityReference" in entry && typeof entry.authorityReference === "string" && entry.authorityReference.startsWith("qa-synthetic-pkg:"));
      if (isQaEntry && !source.store.isQaAcceptance) {
        throw new PlatformError("QA_ISOLATION_VIOLATION", "QA synthetic packaging cannot be attached to a commercial store offer.", 409);
      }
      if (entry.qaScope && entry.qaScope.storeId !== source.storeId) {
        throw new PlatformError("QA_ISOLATION_VIOLATION", "QA packaging scope storeId does not match the offer's store.", 409);
      }
      if (new Set(entry.modifiers.map((modifier) => modifier.optionReference)).size !== entry.modifiers.length) throw new PlatformError("PACKAGE_SOURCE_INVALID", "Modifier selections must be unique.", 422);
    }
    const { expectedVersion, reason, ...draft } = data;
    const value: TrustedPackageVersion = { ...draft, version: expectedVersion + 1, status: "DRAFT", createdByUserId: actorId, approvedByUserId: null, approvedAt: null };
    const row = await tx.systemSetting.create({ data: { key: prefix + value.version, label: "Trusted marketplace packaging", type: "JSON", value: value as unknown as Prisma.InputJsonValue } });
    await tx.adminActivityLog.create({ data: { actorUserId: actorId, action: "CREATE", entityType: "MarketplaceTrustedPackaging", entityId: row.id, message: reason, metadata: { version: value.version, status: value.status, packageCount: value.packages.length } } });
    return value;
}

function proofOfferPackageSignature(
  version: TrustedPackageVersion | null,
  storeId: string,
  offerReference: string,
): string | null {
  if (!version) return null;
  const entries = version.packages
    .filter((entry) => entry.storeId === storeId && entry.offerReference === offerReference)
    .map((entry) => ({
      variantReference: entry.variantReference,
      publicationVersion: entry.publicationVersion,
      modifiers: [...entry.modifiers].sort((a, b) => a.optionReference.localeCompare(b.optionReference)),
      packingRule: entry.packingRule,
      lengthCm: entry.lengthCm,
      widthCm: entry.widthCm,
      heightCm: entry.heightCm,
      weightKg: entry.weightKg,
      authorityReference: entry.authorityReference,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return entries.length ? JSON.stringify(entries) : null;
}

export async function actOnTrustedPackageVersion(
  actorId: string,
  input: z.infer<typeof TrustedPackageActionSchema>,
  reviewScope: "STANDARD" | "QA_ONLY" = "STANDARD",
) {
  const data = TrustedPackageActionSchema.parse(input);
  return prisma.$transaction(tx => decidePackageInTx(tx, actorId, data, reviewScope));
}

async function decidePackageInTx(tx: Prisma.TransactionClient, actorId: string,
  data: z.infer<typeof TrustedPackageActionSchema>, reviewScope: "STANDARD" | "QA_ONLY") {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`;
    const row = await tx.systemSetting.findUnique({ where: { key: prefix + data.version } });
    if (!row || row.updatedAt.toISOString() !== data.expectedUpdatedAt) throw new PlatformError("VERSION_CONFLICT", "Trusted packaging changed. Refresh before review.", 409);
    const prior = TrustedPackageVersionSchema.parse(row.value); const next = { ...prior };
    if (data.action !== "RETIRE" && packagingPeriodEnded(prior.effectiveTo, Date.now())) {
      throw new PlatformError("PACKAGE_PERIOD_ENDED", "This packaging period has ended. Check the current measurements and prepare a new version.", 409);
    }
    const publish = data.action === "APPROVE_AND_ACTIVATE";
    if (data.action === "APPROVE" || publish) {
      const own = prior.createdByUserId === actorId;
      if (prior.status !== "DRAFT" || ((own || publish) && !await isActiveSuperAdmin(tx, actorId))) throw new PlatformError("INDEPENDENT_REVIEW_REQUIRED", "A different authorized administrator must review the measured package evidence.", 403);
      if (own) next.ownerApproved = true;
      next.status = publish ? "ACTIVE" : "APPROVED"; next.approvedByUserId = actorId; next.approvedAt = new Date().toISOString();
    } else if (data.action === "ACTIVATE") {
      if (prior.status !== "APPROVED" || !prior.approvedAt || !prior.approvedByUserId || !hasPolicyApproval(prior.createdByUserId, prior.approvedByUserId, prior.ownerApproved)) throw new PlatformError("APPROVAL_REQUIRED", "Packaging approval is required before activation.", 409);
      next.status = "ACTIVE";
    } else next.status = "RETIRED";
    const beforeRows = await tx.systemSetting.findMany({ where: { key: { startsWith: prefix } } });
    const beforeVersions = beforeRows.flatMap((entry) => {
      const parsedRow = TrustedPackageVersionSchema.safeParse(entry.value);
      return parsedRow.success ? [parsedRow.data] : [];
    });
    if (data.action !== "RETIRE") {
      await validateQaPackageReview(tx, { ...prior, ownerApproved: next.ownerApproved }, pickEffectiveActivePackageVersion(beforeVersions, new Date()), reviewScope === "QA_ONLY");
    }
    await tx.systemSetting.update({ where: { id: row.id, updatedAt: row.updatedAt }, data: { value: next as unknown as Prisma.InputJsonValue } });
    await tx.adminActivityLog.create({ data: { actorUserId: actorId, action: "UPDATE", entityType: "MarketplaceTrustedPackaging", entityId: row.id, message: data.reason, metadata: { ownerApproved: next.ownerApproved === true, version: next.version, beforeStatus: prior.status, afterStatus: next.status } } });
    if (publish || data.action === "ACTIVATE" || data.action === "RETIRE") {
      // Only invalidate stores whose certified proof offer packaging actually changed or was removed;
      // activating a new version to add packaging for another product must not delist live stores.
      const now = new Date();
      const afterVersions = beforeVersions.map((version) => (version.version === next.version ? next : version));
      const beforeActive = pickEffectiveActivePackageVersion(beforeVersions, now);
      const afterActive = pickEffectiveActivePackageVersion(afterVersions, now);
      const certs = await tx.storeCheckoutCertification.findMany({
        where: { status: "APPROVED", expiresAt: { gt: now } },
        select: { storeId: true, proofOfferReference: true },
      });
      const affectedStoreIds = Array.from(
        new Set(
          certs
            .filter((cert) => {
              if (!cert.proofOfferReference) {
                return beforeActive?.version !== afterActive?.version;
              }
              const beforeSig = proofOfferPackageSignature(
                beforeActive,
                cert.storeId,
                cert.proofOfferReference,
              );
              const afterSig = proofOfferPackageSignature(
                afterActive,
                cert.storeId,
                cert.proofOfferReference,
              );
              return beforeSig !== null && beforeSig !== afterSig;
            })
            .map((cert) => cert.storeId),
        ),
      ).sort();
      if (affectedStoreIds.length > 0) {
        const { rebuildStorefrontStoreDocument } = await import("@/lib/services/storefront-store.service");
        for (const affectedStoreId of affectedStoreIds) {
          await bumpStoreCommerceReadinessRevision(tx, affectedStoreId);
          await rebuildStorefrontStoreDocument(affectedStoreId, tx);
        }
      }
    }
    return next;
}

const packageTarget = z.object({
  storeId: z.string().min(1).max(100),
  offerReference: z.string().min(1).max(100),
  offerVersion: z.number().int().positive(),
}).strict();
export const VendorPackageDecisionSchema = z.discriminatedUnion("action", [
  packageTarget.extend({ action: z.literal("APPROVE_VENDOR_PACKAGE"), revision: z.uuid() }),
  packageTarget.extend({
    action: z.literal("CORRECT_AND_ACTIVATE"),
    revision: z.uuid(),
    measurements: CatalogPackagingSchema.omit({ description: true }),
  }),
  packageTarget.extend({
    action: z.literal("MEASURE_AND_ACTIVATE"),
    measurements: CatalogPackagingSchema.omit({ description: true }),
  }),
]);

// Only an administrator measurement can be corrected here. Seller evidence
// remains bound to its submitted revision and can only be signed as supplied.
export async function approveVendorPackage(actorId: string, input: z.infer<typeof VendorPackageDecisionSchema>) {
  const data = VendorPackageDecisionSchema.parse(input);
  return prisma.$transaction(async tx => {
    if (!await isActiveSuperAdmin(tx, actorId)) {
      throw new PlatformError("SUPER_ADMIN_REQUIRED", "Only a Super Admin can approve a package from the store page.", 403);
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`;
    const key = PACKAGING_PREFIX + data.offerReference;
    await tx.$queryRaw`SELECT id FROM "StoreCatalogOffer" WHERE "publicReference" = ${data.offerReference} AND "storeId" = ${data.storeId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "SystemSetting" WHERE key = ${key} FOR UPDATE`;
    const offer = await tx.storeCatalogOffer.findFirst({
      where: { storeId: data.storeId, publicReference: data.offerReference, version: data.offerVersion,
        status: "ACTIVE", publicationStatus: "PUBLISHED", store: { isQaAcceptance: false }, fulfilmentMode: { not: "STORE_PICKUP" } },
      select: { storeSku: true, minimumQuantity: true,
        modifierGroups: { select: { group: { select: { status: true, isRequired: true, minimumSelections: true } } } },
        publicationSnapshots: { where: { status: "PUBLISHED", supersededAt: null }, orderBy: { versionNumber: "desc" }, take: 1, select: { id: true } },
        variant: { select: { publicReference: true } }, store: { select: { ownerUserId: true } } },
    });
    const changed = () => new PlatformError("VERSION_CONFLICT", "The offer or package changed. Refresh and review the latest measurements.", 409);
    if (!offer || offer.publicationSnapshots.length !== 1) throw changed();
    if (Number(offer.minimumQuantity) > 1 || offer.modifierGroups.some(({ group }) => group.status === "ACTIVE" && (group.isRequired || group.minimumSelections > 0))) {
      throw new PlatformError("CUSTOM_PACKING_REQUIRED", "Review the minimum quantity and required options under Delivery policy.", 422);
    }
    const savedSetting = await tx.systemSetting.findUnique({ where: { key }, select: { value: true } });
    const revision = (savedSetting?.value as { revision?: string } | null)?.revision;
    const existing = revision ? await findCatalogPackagingDeclaration(data.offerReference, revision, tx) : null;
    if ((savedSetting && existing?.storeId !== data.storeId) ||
      (data.action !== "MEASURE_AND_ACTIVATE" && existing?.revision !== data.revision)) throw changed();
    if (offer.store.ownerUserId === actorId || (existing?.actorUserId === actorId && existing.source !== "SUPER_ADMIN")) {
      throw new PlatformError("INDEPENDENT_REVIEW_REQUIRED", "A different reviewer must verify your own seller submission.", 403);
    }
    const correction = data.action === "CORRECT_AND_ACTIVATE";
    const sameMeasurements = data.action !== "APPROVE_VENDOR_PACKAGE" && existing &&
      existing.lengthCm === data.measurements.lengthCm && existing.widthCm === data.measurements.widthCm &&
      existing.heightCm === data.measurements.heightCm && existing.weightKg === data.measurements.weightKg;
    if (correction && existing?.source !== "SUPER_ADMIN") throw changed();
    if (data.action === "MEASURE_AND_ACTIVATE" && existing &&
      (existing.source !== "SUPER_ADMIN" || existing.actorUserId !== actorId || !sameMeasurements)) throw changed();
    const declaration = existing && (!correction || sameMeasurements) ? existing :
      (data.action !== "APPROVE_VENDOR_PACKAGE" ? {
      ...data.measurements, source: "SUPER_ADMIN" as const, actorUserId: actorId,
      storeId: data.storeId, offerReference: data.offerReference, revision: randomUUID(),
      submittedAt: new Date().toISOString(), description: ("One packed unit of " + offer.storeSku).slice(0, 500),
    } : null);
    if (!declaration) throw changed();
    const rows = await tx.systemSetting.findMany({ where: { key: { startsWith: prefix } }, select: { key: true, value: true } });
    const versions = rows.flatMap(row => {
      const parsed = TrustedPackageVersionSchema.safeParse(row.value);
      return parsed.success ? [parsed.data] : [];
    });
    const now = new Date();
    const active = pickEffectiveActivePackageVersion(versions, now);
    const entry = {
      storeId: data.storeId, offerReference: data.offerReference, publicationVersion: String(data.offerVersion),
      variantReference: offer.variant.publicReference, modifiers: [], packingRule: "SINGLE_PREPACKAGED_UNIT" as const,
      lengthCm: declaration.lengthCm, widthCm: declaration.widthCm, heightCm: declaration.heightCm, weightKg: declaration.weightKg,
      authorityReference: key + ":" + declaration.revision,
    };
    const sameUnit = (p: TrustedPackageVersion["packages"][number]) =>
      p.storeId === entry.storeId && p.offerReference === entry.offerReference && p.modifiers.length === 0;
    if (correction && !active?.packages.some(p => sameUnit(p) && p.publicationVersion === entry.publicationVersion &&
      p.variantReference === entry.variantReference && p.authorityReference === key + ":" + revision)) throw changed();
    if (active?.packages.some(p => sameUnit(p) && p.publicationVersion === entry.publicationVersion &&
      p.variantReference === entry.variantReference && p.authorityReference === entry.authorityReference &&
      p.lengthCm === entry.lengthCm && p.widthCm === entry.widthCm && p.heightCm === entry.heightCm && p.weightKg === entry.weightKg)) {
      return { version: active.version, status: active.status, offerReference: data.offerReference, replayed: true };
    }
    if (data.action === "MEASURE_AND_ACTIVATE" && existing) throw changed();
    if (versions.some(v => v.status === "ACTIVE" && Date.parse(v.effectiveFrom) > now.getTime() &&
      v.packages.some(p => sameUnit(p) && p.publicationVersion === entry.publicationVersion))) {
      throw new PlatformError("PACKAGE_SCHEDULED", "This package has a scheduled activation. Check the start date in Delivery policy.", 409);
    }
    const { loadActiveParcelProfilesForProof } = await import("@/lib/admin/store-sellable-offer-proof");
    const profiles = await loadActiveParcelProfilesForProof(tx, now);
    if (!profiles.length) throw new PlatformError("NO_PARCEL_PROFILES", "Activate a courier parcel size before approving packaging.", 422);
    if (!packageFitsLimits(entry, profiles)) throw new PlatformError("PACKAGE_LIMIT_EXCEEDED", "The packed size or weight exceeds courier limits. Check the units or repack this item.", 422);
    if (correction) {
      await tx.systemSetting.update({ where: { key }, data: { value: declaration as unknown as Prisma.InputJsonValue } });
    } else if (!existing) {
      await tx.systemSetting.create({ data: { key, label: "Super Admin measured delivery package", type: "JSON",
        value: declaration as unknown as Prisma.InputJsonValue } });
    }
    const reason = (correction ? "Corrected admin package " + revision + " for " : existing ? "Reviewed saved package for " : "Super Admin measured and activated one unit for ") +
      data.offerReference + " revision " + declaration.revision;
    const draft = TrustedPackageDraftSchema.parse({
      packages: [...(active?.packages ?? []).filter(p => !sameUnit(p)), entry],
      bundles: active?.bundles ?? [], effectiveFrom: now.toISOString(), effectiveTo: active?.effectiveTo ?? null,
      expectedVersion: Math.max(0, ...versions.map(v => v.version), ...rows.map(r => Number(/(\d+)$/.exec(r.key)?.[1] ?? 0))),
      reason,
    });
    const saved = await savePackageInTx(tx, actorId, draft, entry);
    const row = await tx.systemSetting.findUniqueOrThrow({ where: { key: prefix + saved.version }, select: { updatedAt: true } });
    const result = await decidePackageInTx(tx, actorId, {
      version: saved.version, expectedUpdatedAt: row.updatedAt.toISOString(), action: "APPROVE_AND_ACTIVATE", reason,
    }, "STANDARD");
    // Do not report success if checkout cannot actually classify this unit.
    const classification = classifyTrustedMarketplaceParcel({
      storeId: data.storeId, lines: [{ offerReference: entry.offerReference, variantReference: entry.variantReference,
        publicationVersion: entry.publicationVersion, quantity: 1, modifiers: [] }],
      profiles, versions: [...versions, result],
    });
    if (classification.status !== "CLASSIFIED" || classification.packageVersion !== result.version) {
      throw new PlatformError("PACKAGE_CLASSIFICATION_FAILED", "Check the active small, medium and large parcel limits before saving. No new package was activated.", 422);
    }
    return { version: result.version, status: result.status, offerReference: data.offerReference, replayed: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
}

/** Reads immutable checkout snapshots; request fields never supply package facts. */
export async function classifyPersistedCheckoutParcel(checkoutReference: string | undefined, storeId: string) {
  const storeRow = await prisma.store.findUnique({ where: { id: storeId }, select: { isQaAcceptance: true } });
  if (!storeRow) {
    return { sizeClass: null, status: "UNKNOWN" as const, reason: "STORE_NOT_FOUND", packageVersion: null, profileId: null, profileVersion: null };
  }
  const checkout = checkoutReference ? await prisma.marketplaceCheckout.findUnique({ where: { publicReference: checkoutReference }, select: { reviewVersion: true, lines: { where: { storeReference: storeId }, include: { modifiers: true } } } }) : null;
  const lines = checkout?.lines.filter((line) => line.reviewVersion === checkout.reviewVersion) ?? [];
  if (lines.length) {
    const offers = await prisma.storeCatalogOffer.findMany({ where: { publicReference: { in: lines.map((line) => line.offerReference) }, storeId, status: "ACTIVE", publicationStatus: "PUBLISHED" }, include: { variant: true } });
    if (lines.some((line) => !offers.some((offer) => offer.publicReference === line.offerReference && offer.variant.publicReference === line.variantReference && String(offer.version) === line.publicationVersion))) {
      return { sizeClass: null, status: "UNKNOWN" as const, reason: "PACKAGE_SOURCE_REVISION_STALE", packageVersion: null, profileId: null, profileVersion: null };
    }
  }
  const versions = await listTrustedPackageVersions();
  // Changed vendor evidence invalidates its old review; declarations never authorize a tariff.
  for (const version of versions) for (const entry of version.packages) {
    if (entry.storeId !== storeId || !lines.some(line => line.offerReference === entry.offerReference) || !entry.authorityReference.startsWith(PACKAGING_PREFIX)) continue;
    const row = await prisma.systemSetting.findUnique({ where: { key: PACKAGING_PREFIX + entry.offerReference } });
    const revision = (row?.value as { revision?: string } | null)?.revision;
    if (!revision || entry.authorityReference !== `${PACKAGING_PREFIX}${entry.offerReference}:${revision}`) entry.authorityReference = "STALE_VENDOR_MEASUREMENTS";
  }
  const currentVersions = versions.map(version => ({ ...version, packages: version.packages.filter(entry => entry.authorityReference !== "STALE_VENDOR_MEASUREMENTS") }));
  return classifyTrustedMarketplaceParcel({ storeId, storeIsQaAcceptance: Boolean(storeRow?.isQaAcceptance), lines, versions: currentVersions, profiles: await publicParcelProfiles() });
}
