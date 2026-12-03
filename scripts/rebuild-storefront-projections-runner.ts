import { prisma } from "@/lib/db/prisma";
import { StorefrontProjectionService } from "@/lib/services/storefront-projection.service";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { rebuildStorefrontCategoryDocument } from "@/lib/services/storefront-category.service";
import { diagnoseStorefrontProjectionEligibility } from "@/lib/production-readiness/storefront-diagnostics";

async function main() {
  const snapshots = await prisma.catalogPublicationSnapshot.findMany({
    where: { status: "PUBLISHED", supersededAt: null },
    select: { publicReference: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const projectionService = new StorefrontProjectionService();
  let snapshotsRebuilt = 0;
  let snapshotFailures = 0;
  for (const snapshot of snapshots) {
    try {
      await projectionService.buildPublishedSnapshot(snapshot.publicReference);
      snapshotsRebuilt += 1;
    } catch (error) {
      snapshotFailures += 1;
      console.error("[rebuild-storefront-projections] snapshot rebuild failed", {
        snapshotReference: snapshot.publicReference,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const stores = await prisma.store.findMany({
    where: { status: "ACTIVE", isQaAcceptance: false },
    select: { id: true, slug: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  let storesRebuilt = 0;
  for (const store of stores) {
    await rebuildStorefrontStoreDocument(store.id);
    storesRebuilt += 1;
  }

  const categories = await prisma.catalogCategory.findMany({
    where: { status: "ACTIVE" },
    select: { id: true },
    orderBy: [{ path: "asc" }],
  });
  let categoriesRebuilt = 0;
  for (const category of categories) {
    await rebuildStorefrontCategoryDocument(category.id);
    categoriesRebuilt += 1;
  }

  const eligibility = await diagnoseStorefrontProjectionEligibility(prisma);
  console.log(
    JSON.stringify(
      {
        snapshotsScanned: snapshots.length,
        snapshotsRebuilt,
        snapshotFailures,
        storesRebuilt,
        categoriesRebuilt,
        eligibility,
      },
      null,
      2,
    ),
  );
  if (snapshotFailures > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error("Storefront projection rebuild failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
