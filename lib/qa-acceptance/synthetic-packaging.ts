import { selectionKey } from "./package-review";
import { QaAcceptanceRole, QaAcceptanceRunStatus } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { resolveQaAcceptanceLaneConfig } from "./config";
import {
  actOnTrustedPackageVersion,
  pickEffectiveActivePackageVersion,
  listTrustedPackageVersionsSafely,
  saveTrustedPackageVersion,
} from "@/lib/marketplace-checkout/parcel-configuration.service";
import { recordAdminActivity } from "@/lib/services/admin-activity.service";

export class QaPackagingError extends Error {
  constructor(
    readonly code:
      | "QA_INVALID_INPUT"
      | "QA_NOT_FOUND"
      | "QA_CONFIG_UNAVAILABLE"
      | "QA_ISOLATION_VIOLATION"
      | "QA_CONFLICT",
    message: string,
  ) {
    super(message);
    this.name = "QaPackagingError";
  }
}

export async function recordQaSyntheticPackageDraft(input: Readonly<{
  actorUserId: string;
  runId: string;
  storeId: string;
  offerReference: string;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  weightKg: number;
  reason: string;
}>) {
  const config = resolveQaAcceptanceLaneConfig();
  if (!config.eligible) {
    throw new QaPackagingError("QA_CONFIG_UNAVAILABLE", config.reason);
  }

  const [run, store, vendorPrincipal, offer] = await Promise.all([
    prisma.qaAcceptanceRun.findUnique({ where: { id: input.runId } }),
    prisma.store.findUnique({
      where: { id: input.storeId },
      select: { id: true, name: true, status: true, isQaAcceptance: true },
    }),
    prisma.qaAcceptancePrincipal.findFirst({
      where: { storeId: input.storeId, role: QaAcceptanceRole.VENDOR, active: true, revokedAt: null },
      select: { id: true },
    }),
    prisma.storeCatalogOffer.findUnique({
      where: { publicReference: input.offerReference },
      include: {
        variant: { select: { publicReference: true } },
        modifierGroups: {
          include: {
            group: {
              include: {
                options: { where: { status: "ACTIVE" }, orderBy: [{ displayOrder: "asc" }, { id: "asc" }] },
              },
            },
          },
          orderBy: [{ displayOrder: "asc" }, { groupId: "asc" }],
        },
      },
    }),
  ]);

  if (!run || run.status !== QaAcceptanceRunStatus.ACTIVE) {
    throw new QaPackagingError("QA_ISOLATION_VIOLATION", "An active QA acceptance run is required to record QA synthetic packaging.");
  }
  if (!store?.isQaAcceptance || !vendorPrincipal) {
    throw new QaPackagingError("QA_ISOLATION_VIOLATION", "Synthetic QA packaging is restricted strictly to actively enrolled QA stores.");
  }
  if (run.storeId && run.storeId !== store.id) {
    throw new QaPackagingError("QA_ISOLATION_VIOLATION", "Target QA store does not match the selected QA acceptance run.");
  }
  if (!offer || offer.storeId !== store.id || offer.status !== "ACTIVE" || offer.publicationStatus !== "PUBLISHED") {
    throw new QaPackagingError("QA_INVALID_INPUT", "Offer must be ACTIVE and PUBLISHED on the enrolled QA store before recording QA packaging.");
  }

  const modifiers = offer.modifierGroups
    .filter((link) => link.group.status === "ACTIVE")
    .flatMap((link) => {
      const min = Math.max(link.group.isRequired ? 1 : 0, link.group.minimumSelections);
      return min > 0 && link.group.options[0]
        ? [{ optionReference: link.group.options[0].publicReference, quantity: min }]
        : [];
    });

  const { versions } = await listTrustedPackageVersionsSafely();
  const latestVersion = Math.max(0, ...versions.map((v) => v.version));
  // The version counter is global, but only the effective snapshot can supply
  // carry-forward entries. A pending commercial draft is never a QA baseline.
  const active = pickEffectiveActivePackageVersion(versions, new Date());

  const entry = {
    storeId: store.id,
    offerReference: offer.publicReference,
    variantReference: offer.variant.publicReference,
    publicationVersion: String(offer.version),
    modifiers,
    packingRule: "SINGLE_PREPACKAGED_UNIT" as const,
    lengthCm: input.lengthCm,
    widthCm: input.widthCm,
    heightCm: input.heightCm,
    weightKg: input.weightKg,
    authorityReference: `qa-synthetic-pkg:${run.publicReference}:${offer.publicReference}:v${offer.version}`,
    qaScope: {
      qaAcceptanceOnly: true as const,
      runReference: run.publicReference,
      storeId: store.id,
    },
  };

  const preservedPackages = (active?.packages ?? []).filter(
    (prior) => selectionKey(prior) !== selectionKey(entry),
  );

  const created = await saveTrustedPackageVersion(input.actorUserId, {
    expectedVersion: latestVersion,
    effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
    effectiveTo: active?.effectiveTo ?? null,
    packages: [...preservedPackages, entry],
    bundles: active?.bundles ?? [],
    reason: `[QA_SYNTHETIC:${run.publicReference}] ${input.reason.trim()}`,
  });

  await recordAdminActivity({
    actorUserId: input.actorUserId,
    action: "CREATE",
    entityType: "QaSyntheticPackaging",
    entityId: `${store.id}:${offer.publicReference}:v${created.version}`,
    message: `Recorded QA synthetic package draft v${created.version} for ${offer.publicReference} (${input.lengthCm}x${input.widthCm}x${input.heightCm} cm, ${input.weightKg} kg)`,
    metadata: {
      runReference: run.publicReference,
      storeId: store.id,
      offerReference: offer.publicReference,
      offerVersion: offer.version,
      packageVersion: created.version,
      baseVersion: active?.version ?? null,
      qaAcceptanceOnly: true,
    },
  });

  const updatedAt = await readTrustedPackageUpdatedAt(created.version);
  return { ...created, updatedAt };
}

async function readTrustedPackageUpdatedAt(version: number): Promise<string> {
  const row = await prisma.systemSetting.findUniqueOrThrow({
    where: { key: `production_marketplace_trusted_packages_v${version}` },
    select: { updatedAt: true },
  });
  return row.updatedAt.toISOString();
}

export async function reviewAndActivateQaSyntheticPackaging(input: Readonly<{
  actorUserId: string;
  version: number;
  expectedUpdatedAt: string;
  action: "APPROVE" | "ACTIVATE";
  reason: string;
}>) {
  const config = resolveQaAcceptanceLaneConfig();
  if (!config.eligible) {
    throw new QaPackagingError("QA_CONFIG_UNAVAILABLE", config.reason);
  }

  const acted = await actOnTrustedPackageVersion(input.actorUserId, {
    version: input.version,
    expectedUpdatedAt: input.expectedUpdatedAt,
    action: input.action,
    reason: `[QA_SYNTHETIC_REVIEW] ${input.reason.trim()}`,
  }, "QA_ONLY");
  const updatedAt = await readTrustedPackageUpdatedAt(acted.version);
  return { ...acted, updatedAt };
}
