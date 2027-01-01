import { randomUUID } from "node:crypto";
import { CatalogPackagingSchema } from "@/lib/validation/catalog-packaging";
import { packageFitsLimits } from "@/lib/catalog/package-fit";
import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { packagingPeriodEnded, pickEffectiveActivePackageVersion } from "./effective-packaging";
export { pickEffectiveActivePackageVersion } from "./effective-packaging";
import { selectionKey, validateQaPackageReview } from "@/lib/qa-acceptance/package-review";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PlatformError } from "@/lib/client-platform/contracts";
import { publicParcelProfiles } from "@/lib/commercial/parcel-profiles";
import { classifyTrustedMarketplaceParcel, consignmentSignature, TrustedPackageSchema, TrustedConsignmentSchema, TrustedPackageVersionSchema, type TrustedPackageVersion } from "./parcel-classification";
import { syncStoreReadinessAfterCatalogOfferChange } from "@/lib/admin/store-readiness-sync";
import { PACKAGE_HOLD_PREFIX } from "@/lib/catalog/packaging-keys";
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

export async function listTrustedPackageVersionsSafely(db: Pick<Prisma.TransactionClient, "systemSetting"> = prisma): Promise<{
  versions: TrustedPackageVersionRecord[];
  malformedKeys: string[];
}> {
  const rows = await db.systemSetting.findMany({ where: { key: { startsWith: prefix } }, orderBy: { createdAt: "desc" } });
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
  data: z.infer<typeof TrustedPackageDraftSchema>, onlyNewEntry?: z.infer<typeof TrustedPackageSchema> | z.infer<typeof TrustedConsignmentSchema>) {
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
    const packages = onlyNewEntry ? (onlyNewEntry.packingRule === "SINGLE_PREPACKAGED_UNIT" ? [onlyNewEntry] : []) : data.packages;
    const bundles = onlyNewEntry ? (onlyNewEntry.packingRule === "MEASURED_SEALED_CONSIGNMENT" ? [onlyNewEntry] : []) : data.bundles ?? [];
    const bundleLines = bundles.flatMap(bundle => bundle.lines.map(line => ({ ...line, storeId: bundle.storeId, qaScope: undefined })));
    for (const entry of [...packages, ...bundleLines]) {
      const source = await tx.storeCatalogOffer.findUnique({ where: { publicReference: entry.offerReference }, include: { store: { select: { isQaAcceptance: true } }, variant: true, publicationSnapshots: { where: { status: "PUBLISHED" }, orderBy: { versionNumber: "desc" }, take: 1 } } });
      // Checkout records the offer revision as publicationVersion. Snapshot
      // publication IDs use a separate namespace and cannot be compared to it.
      if (!source || source.status !== "ACTIVE" || source.publicationStatus !== "PUBLISHED" || String(source.version) !== entry.publicationVersion || source.storeId !== entry.storeId || source.variant.publicReference !== entry.variantReference || source.publicationSnapshots.length !== 1) throw new PlatformError("PACKAGE_SOURCE_INVALID", "Packaging must identify the actual published store offer, variant and current revision.", 422);
      if (onlyNewEntry && source.store.isQaAcceptance) {
        throw new PlatformError("QA_ISOLATION_VIOLATION", "Review test packaging through QA acceptance.", 409);
      }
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
  minimumQuantity: number,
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
  const consignments = (version.bundles ?? [])
    .filter(b => b.storeId === storeId && b.lines.length === 1 && b.lines[0].offerReference === offerReference &&
      b.lines[0].quantity === minimumQuantity)
    .map(b => JSON.stringify({ ...b, lines: consignmentSignature(b.lines) })).sort();
  return entries.length || consignments.length ? JSON.stringify([entries, consignments]) : null;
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
    const current = pickEffectiveActivePackageVersion(beforeVersions, new Date());
    if (data.action !== "RETIRE") {
      if (current && prior.version < current.version) {
        throw new PlatformError("VERSION_CONFLICT", "A newer package version is already in use. Prepare a review from the current measurements.", 409);
      }
      await validateQaPackageReview(tx, { ...prior, ownerApproved: next.ownerApproved }, current, reviewScope === "QA_ONLY");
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
      if (next.status === "ACTIVE") {
        await releaseReplacedPackages(tx, next, beforeActive, afterActive?.version === next.version);
      }
      const certs = await tx.storeCheckoutCertification.findMany({
        where: { status: "APPROVED", expiresAt: { gt: now } },
        select: { storeId: true, proofOfferReference: true },
      });
      const bundleOffers = new Set([...(beforeActive?.bundles ?? []), ...(afterActive?.bundles ?? [])]
        .flatMap(bundle => bundle.lines.length === 1 ? [bundle.lines[0].offerReference] : []));
      const quantities = new Map(bundleOffers.size ? (await tx.storeCatalogOffer.findMany({
        where: { publicReference: { in: [...bundleOffers] } }, select: { publicReference: true, minimumQuantity: true },
      })).map(offer => [offer.publicReference, Math.max(1, Math.ceil(Number(offer.minimumQuantity)))]) : []);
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
                quantities.get(cert.proofOfferReference) ?? 1,
              );
              const afterSig = proofOfferPackageSignature(
                afterActive,
                cert.storeId,
                cert.proofOfferReference,
                quantities.get(cert.proofOfferReference) ?? 1,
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

// A saved declaration alone must never put a withdrawn delivery offer back
// on sale. Both the review queue and the inline owner action come through here.
async function releaseReplacedPackages(
  tx: Prisma.TransactionClient, version: TrustedPackageVersion, previous: TrustedPackageVersion | null, effective: boolean,
) {
  const unchanged = new Set(previous?.packages.map(entry => JSON.stringify(entry)));
  const units = version.packages.filter(p => !p.modifiers.length && !p.qaScope && !unchanged.has(JSON.stringify(p)));
  if (!units.length) return;
  const holds = await tx.systemSetting.findMany({
    where: { key: { in: units.map(p => PACKAGE_HOLD_PREFIX + p.offerReference) } }, select: { key: true },
  });
  if (!holds.length) return;
  if (!effective) throw new PlatformError("PACKAGE_REPLACEMENT_REQUIRED",
    "Activate replacement measurements now before scheduling future changes.", 409);
  const { loadActiveParcelProfilesForProof } = await import("@/lib/admin/store-sellable-offer-proof");
  const profiles = await loadActiveParcelProfilesForProof(tx);
  const restored = new Set<string>();
  for (const hold of holds) {
    const ref = hold.key.slice(PACKAGE_HOLD_PREFIX.length);
    const offer = await tx.storeCatalogOffer.findUnique({ where: { publicReference: ref },
      select: { storeId: true, version: true, variant: { select: { publicReference: true } } } });
    const unit = units.find(p => p.offerReference === ref && p.storeId === offer?.storeId &&
      p.publicationVersion === String(offer.version) && p.variantReference === offer.variant.publicReference);
    const declaration = unit && unit.authorityReference.startsWith(PACKAGING_PREFIX + ref + ":") &&
      await findCatalogPackagingDeclaration(ref,
      unit.authorityReference.slice((PACKAGING_PREFIX + ref + ":").length), tx);
    if (!unit || !declaration || declaration.storeId !== unit.storeId ||
        declaration.lengthCm !== unit.lengthCm || declaration.widthCm !== unit.widthCm ||
        declaration.heightCm !== unit.heightCm || declaration.weightKg !== unit.weightKg) {
      throw new PlatformError("VERSION_CONFLICT", "The replacement package changed. Review its current measurements.", 409);
    }
    const classification = classifyTrustedMarketplaceParcel({ storeId: unit.storeId, profiles, versions: [version],
      lines: [{ offerReference: ref, variantReference: unit.variantReference, publicationVersion: unit.publicationVersion,
        quantity: 1, modifiers: [] }] });
    if (classification.status !== "CLASSIFIED") {
      throw new PlatformError("PACKAGE_CLASSIFICATION_FAILED", "The replacement must fit the current courier limits.", 422);
    }
    await tx.systemSetting.delete({ where: { key: hold.key } });
    restored.add(unit.storeId);
  }
  const { rebuildStorefrontStoreDocument } = await import("@/lib/services/storefront-store.service");
  for (const storeId of [...restored].sort()) await rebuildStorefrontStoreDocument(storeId, tx);
}

async function activateInlinePackage(
  tx: Prisma.TransactionClient, actorId: string, draft: z.infer<typeof TrustedPackageDraftSchema>,
  entry: z.infer<typeof TrustedPackageSchema> | z.infer<typeof TrustedConsignmentSchema>,
) {
    const saved = await savePackageInTx(tx, actorId, draft, entry);
    const row = await tx.systemSetting.findUniqueOrThrow({ where: { key: prefix + saved.version }, select: { updatedAt: true } });
    return decidePackageInTx(tx, actorId, {
      version: saved.version, expectedUpdatedAt: row.updatedAt.toISOString(), action: "APPROVE_AND_ACTIVATE", reason: draft.reason,
    }, "STANDARD");
}

// Direct authoring only accepts one measured selection. Never trust a browser
// to reconstruct, replace or sign the other stores in a shared snapshot.
export const MeasuredPackageCommand = z.object({
  action: z.literal("SAVE_AND_ACTIVATE"),
  expectedActiveVersion: z.number().int().nonnegative(),
  reason: z.string().trim().min(10).max(500),
  entry: z.discriminatedUnion("packingRule", [TrustedPackageSchema, TrustedConsignmentSchema]),
}).strict();

export async function publishMeasuredPackage(actorId: string, input: unknown) {
  const { entry, reason, expectedActiveVersion } = MeasuredPackageCommand.parse(input);
  return prisma.$transaction(async tx => {
    if (!await isActiveSuperAdmin(tx, actorId)) {
      throw new PlatformError("SUPER_ADMIN_REQUIRED", "Only a Super Admin can sign and activate measurements directly.", 403);
    }
    if (("qaScope" in entry && entry.qaScope) || entry.authorityReference.startsWith("qa-synthetic-pkg:") ||
        entry.authorityReference.startsWith(PACKAGING_PREFIX)) {
      throw new PlatformError("PACKAGE_SOURCE_INVALID", "Review linked submissions in their own queue. Enter a separate measurement reference here.", 422);
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`;
    const { versions, malformedKeys } = await listTrustedPackageVersionsSafely(tx);
    const now = new Date();
    const active = pickEffectiveActivePackageVersion(versions, now);
    if ((active?.version ?? 0) !== expectedActiveVersion) {
      throw new PlatformError("VERSION_CONFLICT", "Packaging changed. Reload before activating the measurements.", 409);
    }
    const single = entry.packingRule === "SINGLE_PREPACKAGED_UNIT";
    const matchesUnit = (p: z.infer<typeof TrustedPackageSchema>) => single && selectionKey(p) === selectionKey(entry);
    const matchesBundle = (b: z.infer<typeof TrustedConsignmentSchema>) => !single && b.storeId === entry.storeId &&
      consignmentSignature(b.lines) === consignmentSignature(entry.lines);
    if (versions.some(v => v.status === "ACTIVE" && Date.parse(v.effectiveFrom) > now.getTime() &&
      (v.packages.some(matchesUnit) || v.bundles?.some(matchesBundle)))) {
      throw new PlatformError("PACKAGE_SCHEDULED", "Review the scheduled packaging before changing this selection.", 409);
    }
    if (single && !entry.modifiers.length && await tx.systemSetting.findUnique({
      where: { key: PACKAGING_PREFIX + entry.offerReference }, select: { id: true },
    })) {
      throw new PlatformError("PACKAGE_SOURCE_INVALID", "Review this saved unit on the store page before replacing its measurements.", 409);
    }
    const draft = TrustedPackageDraftSchema.parse({
      packages: [...(active?.packages ?? []).filter(p => !matchesUnit(p)), ...(single ? [entry] : [])],
      bundles: [...(active?.bundles ?? []).filter(b => !matchesBundle(b)), ...(single ? [] : [entry])],
      effectiveFrom: now.toISOString(), effectiveTo: active?.effectiveTo ?? null, reason,
      expectedVersion: Math.max(0, ...versions.map(v => v.version), ...malformedKeys.map(k => Number(/(\d+)$/.exec(k)?.[1] ?? 0))),
    });
    const result = await activateInlinePackage(tx, actorId, draft, entry);
    const { loadActiveParcelProfilesForProof } = await import("@/lib/admin/store-sellable-offer-proof");
    const classification = classifyTrustedMarketplaceParcel({
      storeId: entry.storeId, versions: [...versions, result], profiles: await loadActiveParcelProfilesForProof(tx, now),
      lines: single ? [{ ...entry, quantity: 1 }] : entry.lines,
    });
    if (classification.status !== "CLASSIFIED" || classification.packageVersion !== result.version) {
      throw new PlatformError("PACKAGE_CLASSIFICATION_FAILED", "Check the package against the active courier sizes. No changes were saved.", 422);
    }
    return { version: result.version, status: result.status };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
}

const packageTarget = z.object({
  storeId: z.string().min(1).max(100),
  offerReference: z.string().min(1).max(100),
  offerVersion: z.number().int().positive(),
}).strict();
export const VendorPackageDecisionSchema = z.discriminatedUnion("action", [
  packageTarget.extend({
    action: z.literal("DELETE_PACKAGE"), revision: z.uuid(),
    expectedActiveVersion: z.number().int().nonnegative(),
    reason: z.string().trim().min(10).max(500),
  }),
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
    const removing = data.action === "DELETE_PACKAGE";
    const offer = await tx.storeCatalogOffer.findFirst({
      where: { storeId: data.storeId, publicReference: data.offerReference, version: data.offerVersion,
        ...(removing ? {} : { status: "ACTIVE", publicationStatus: "PUBLISHED" }),
        store: { isQaAcceptance: false }, fulfilmentMode: { not: "STORE_PICKUP" } },
      select: { id: true, storeSku: true, minimumQuantity: true,
        modifierGroups: { select: { group: { select: { status: true, isRequired: true, minimumSelections: true } } } },
        publicationSnapshots: { where: { status: "PUBLISHED", supersededAt: null }, orderBy: { versionNumber: "desc" }, take: 1, select: { id: true } },
        variant: { select: { publicReference: true } }, store: { select: { ownerUserId: true } } },
    });
    const changed = () => new PlatformError("VERSION_CONFLICT", "The offer or package changed. Refresh and review the latest measurements.", 409);
    if (!offer || (!removing && offer.publicationSnapshots.length !== 1)) throw changed();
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
    const rows = await tx.systemSetting.findMany({ where: { key: { startsWith: prefix } }, select: { key: true, value: true } });
    const versions = rows.flatMap(row => {
      const parsed = TrustedPackageVersionSchema.safeParse(row.value);
      return parsed.success ? [parsed.data] : [];
    });
    const now = new Date();
    const active = pickEffectiveActivePackageVersion(versions, now);
    const latest = Math.max(0, ...versions.map(v => v.version), ...rows.map(r => Number(/(\d+)$/.exec(r.key)?.[1] ?? 0)));
    if (removing) {
      if (!existing || (active?.version ?? 0) !== data.expectedActiveVersion) throw changed();
      const isUnit = (entry: TrustedPackageVersion["packages"][number]) =>
        entry.storeId === data.storeId && entry.offerReference === data.offerReference && !entry.modifiers.length;
      const units = active?.packages.filter(isUnit) ?? [];
      if (units.some(entry => entry.qaScope || !entry.authorityReference.startsWith(key + ":"))) {
        throw new PlatformError("CUSTOM_PACKING_REQUIRED", "This offer has separate manual packaging. Review it under Delivery policy.", 409);
      }
      if (versions.some(v => v.status === "ACTIVE" && Date.parse(v.effectiveFrom) > now.getTime() && v.packages.some(isUnit))) {
        throw new PlatformError("PACKAGE_SCHEDULED", "Review the scheduled package under Delivery policy before deleting these measurements.", 409);
      }
      // Replace only this selection. Retiring a whole version would restore
      // older units and could withdraw unrelated stores or sealed bundles.
      let version = active?.version ?? 0;
      if (active && units.length) {
        const replacement = TrustedPackageVersionSchema.parse({
          version: latest + 1, status: "ACTIVE", effectiveFrom: now.toISOString(), effectiveTo: active.effectiveTo,
          createdByUserId: actorId, approvedByUserId: actorId, approvedAt: now.toISOString(), ownerApproved: true,
          removedDeclarationRevision: existing.revision, bundles: active.bundles ?? [],
          packages: active.packages.filter(entry => !isUnit(entry)),
        });
        version = replacement.version;
        await tx.systemSetting.create({ data: {
          key: prefix + version, label: "Trusted marketplace packaging", type: "JSON",
          value: replacement as unknown as Prisma.InputJsonValue,
        } });
      }
      await tx.systemSetting.delete({ where: { key } });
      const holdKey = PACKAGE_HOLD_PREFIX + data.offerReference;
      const value = { storeId: data.storeId, removedRevision: existing.revision };
      await tx.systemSetting.upsert({ where: { key: holdKey }, update: { value },
        create: { key: holdKey, label: "Awaiting replacement packaging", type: "JSON", value } });
      await tx.adminActivityLog.create({ data: {
        actorUserId: actorId, action: "DELETE", entityType: "VendorCatalogPackaging", entityId: offer.id,
        message: data.reason, metadata: { storeId: data.storeId, offerReference: data.offerReference,
          offerVersion: data.offerVersion, beforeVersion: data.expectedActiveVersion, version, revision: existing.revision,
          source: existing.source ?? "VENDOR", lengthCm: existing.lengthCm, widthCm: existing.widthCm,
          heightCm: existing.heightCm, weightKg: existing.weightKg },
      } });
      await syncStoreReadinessAfterCatalogOfferChange(tx, data.storeId, [data.offerReference]);
      return { version, offerReference: data.offerReference, status: "DELETED" as const, replayed: false };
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
      expectedVersion: latest,
      reason,
    });
    const result = await activateInlinePackage(tx, actorId, draft, entry);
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
