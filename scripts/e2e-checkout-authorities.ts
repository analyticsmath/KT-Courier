import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { isDisposableBrowserValidationAllowed, isLocalStorefrontValidationAllowed } from "@/lib/testing/safe-postgres-validator";
import { isActualProductionInstance } from "@/lib/promotions/production-lock";
import { assertStoreCurrentlySellingLive } from "@/lib/storefront/store-live-authority";
import { activePublicStoreDocumentSql } from "@/lib/storefront/sql-store-publication";
import { pickupCertificationFingerprint } from "@/lib/admin/store-checkout-certification.service";
import { prisma } from "@/lib/db/prisma";
import { REAL_CHECKOUT_PROOF_EVIDENCE_TYPE } from "@/lib/admin/store-checkout-proof-constants";
import { STORE_CHECKOUT_ENGINE_PROOF_SUITE_SHA } from "@/lib/admin/store-checkout-engine-proof.service";
import { getGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
import { saveDeliveryConfiguration } from "@/lib/client-platform/delivery.service";
import { DISPOSABLE_COLLECTION_SCHEDULE } from "./fixtures/scheduled-collection-policy";
import { INITIAL_DELIVERY } from "@/lib/client-platform/initial-delivery";
import { saveParcelProfile } from "@/lib/commercial/parcel-profiles";
import { saveDeliveryMatrix, actOnDeliveryMatrix, listDeliveryMatrices } from "@/lib/marketplace-checkout/delivery-policy-configuration";
import { createCommissionPlan, submitCommissionPlan, approveCommissionPlan, activateCommissionPlan } from "@/lib/services/commission-plan.service";
import { loadSignupAgreement } from "@/lib/auth/signup-agreement.server";
import { createLegalDocumentDraft, publishLegalDocumentVersion } from "@/lib/services/legal-documents.service";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { createStoreOrderOperationalPolicy, submitStoreOrderOperationalPolicy, approveStoreOrderOperationalPolicy, activateStoreOrderOperationalPolicy } from "@/lib/store-orders/operational-policy.service";
import { assertDisposablePaystackAcceptance } from "@/lib/testing/disposable-paystack-policy";

async function createSyntheticStoreCommission(storeId: string, slug: string, makerId: string, checkerId: string, residual = false) {
  // The public fixture must be sellable under the real reviewed 8–10% terms.
  // The non-public residual-arithmetic store retains its intentionally
  // noncommercial 50% test agreement in this isolated database only.
  const plan = await createCommissionPlan({ subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: `STORE:${storeId}`, basisType: "ORDER_SUBTOTAL", effectiveFrom: "2026-01-01T00:00:00.000Z", calculationVersion: residual ? "disposable-residual-v2" : "disposable-browser-negotiated-v2", rules: [{ ruleCode: "DISPOSABLE_PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: residual ? 5000 : 800, priority: 1 }], actorUserId: makerId, operationId: `disposable-${slug}-create` });
  await submitCommissionPlan(plan.id, makerId, `disposable-${slug}-submit`);
  await approveCommissionPlan(plan.id, checkerId, `disposable-${slug}-review`);
  await activateCommissionPlan(plan.id, checkerId, `disposable-${slug}-activate`, { allowTestOnlyBypass: true });
}

/** Only supplies the already established synthetic commission fixture; never seller legal identity. */
export async function createDisposableNewVendorCommission(storeId: string) {
  assertDisposablePaystackAcceptance();
  const rows = await prisma.$queryRaw<Array<{ database: string; role: string }>>`SELECT current_database() AS database, current_user AS role`;
  if (rows[0]?.database !== "kt_phase75_e2e" || rows[0]?.role !== "kt_phase75_e2e") throw new Error("Disposable browser database identity is required.");
  const store = await prisma.store.findUniqueOrThrow({ where: { id: storeId }, include: { ownerUser: { select: { email: true } } } });
  if (store.status !== "ACTIVE" || !/^e2e-vendor-five-[a-f0-9]{8}@ktcouriers\.local$/.test(store.ownerUser?.email ?? "")) throw new Error("Only the new synthetic browser vendor is eligible for this fixture.");
  const [maker, checker] = await Promise.all([prisma.user.findUniqueOrThrow({ where: { email: "superadmin@ktcouriers.local" } }), prisma.user.findUniqueOrThrow({ where: { email: "disposable-checkout-reviewer@example.test" } })]);
  await createSyntheticStoreCommission(store.id, store.slug, maker.id, checker.id);
}

/** Check both environment and actual PostgreSQL identity before privileged fixture writes. */
async function assertDisposableCheckoutFixtureIdentity() {
  if (process.env.NODE_ENV !== "test" || !isDisposableBrowserValidationAllowed()
    || !isLocalStorefrontValidationAllowed() || isActualProductionInstance()) {
    throw new Error("Checkout fixtures require the isolated browser database and both validation lanes.");
  }
  const url = new URL(process.env.DATABASE_URL!);
  if (!["localhost", "127.0.0.1", "db"].includes(url.hostname) || url.username !== "kt_phase75_e2e") {
    throw new Error("Checkout fixtures require the isolated browser database role.");
  }
  const rows = await prisma.$queryRaw<Array<{ database: string; role: string }>>`SELECT current_database() AS database, current_user AS role`;
  if (rows[0]?.database !== "kt_phase75_e2e" || rows[0]?.role !== "kt_phase75_e2e") {
    throw new Error("Checkout fixtures require the isolated browser database identity.");
  }
}

/** Run after all catalog fixtures are present, before starting browsers. Check
 * both canonical checkout and the exact public SQL exposure path. */
export async function assertDisposableCheckoutFixturesPublic() {
  await assertDisposableCheckoutFixtureIdentity();
  for (const slug of ["e2e-store", "e2e-other-store"]) {
    const store = await prisma.store.findUniqueOrThrow({ where: { slug } });
    await assertStoreCurrentlySellingLive(prisma, store.id);
    // The residual-arithmetic store deliberately has no searchable product
    // documents; do not expose its synthetic cent/large prices in listings.
    if (slug === "e2e-other-store") continue;
    const rows = await prisma.$queryRaw<Array<{ storeId: string }>>(Prisma.sql`
      SELECT "StorefrontStoreDocument"."storeId" FROM "StorefrontStoreDocument"
      WHERE "StorefrontStoreDocument"."storeId" = ${store.id}
        AND "StorefrontStoreDocument"."publicStatus" = 'ACTIVE'
        AND ${activePublicStoreDocumentSql}
    `);
    if (rows.length !== 1) throw new Error(`Disposable store ${slug} is not publicly projected; fix fixture evidence before browser testing.`);
  }
}

/** Synthetic browser authority, never a production business approval or provider proof. */
export async function createDisposableCheckoutAuthorities() {
  await assertDisposableCheckoutFixtureIdentity();
  const maker = await prisma.user.findUniqueOrThrow({ where: { email: "superadmin@ktcouriers.local" } });
  const checker = await prisma.user.create({ data: { email: "disposable-checkout-reviewer@example.test", name: "Disposable checkout reviewer", role: "SUPER_ADMIN", status: "ACTIVE" } });
  // Payment preparation requires an effective vendor policy before any charge.
  // Establish it during guarded fixture bootstrap, using the normal independent
  // approval/activation authority rather than after a paid order is created.
  const fulfilment = await createStoreOrderOperationalPolicy({ name: "Disposable store-order operational policy", versionNumber: 1, acceptanceWindowSeconds: 3600, customerDecisionWindowSeconds: 3600, maximumPrepMinutes: 120, maximumPrepExtensionMinutes: 60, maximumIssueCount: 10, maximumSubstitutionProposalsPerLine: 3, substitutionMode: "CUSTOMER_APPROVAL_REQUIRED", effectiveFrom: new Date("2026-01-01") });
  await submitStoreOrderOperationalPolicy(fulfilment.publicReference);
  await approveStoreOrderOperationalPolicy({ publicReference: fulfilment.publicReference, approvedByUserId: checker.id });
  await activateStoreOrderOperationalPolicy({ publicReference: fulfilment.publicReference, activatedByUserId: maker.id });
  const region = await prisma.deliveryRegion.findUniqueOrThrow({ where: { slug: "johannesburg-metro" } });
  const initial = INITIAL_DELIVERY[0];
  const priorService = await prisma.deliveryServiceDefinition.findFirst({ where: { stableKey: initial.stableKey }, orderBy: { versionNumber: "desc" } });
  await saveDeliveryConfiguration(maker.id, { ...initial, collectionSchedule: DISPOSABLE_COLLECTION_SCHEDULE, regionIds: [region.id], expectedVersion: priorService?.versionNumber ?? 0, reason: "Disposable service fixture; no production coverage approval implied." });
  for (const parcel of [
    { stableKey: "SMALL", displayName: "Disposable small parcel", lengthCm: 30, widthCm: 20, heightCm: 15, maximumWeightKg: 10 },
    { stableKey: "MEDIUM", displayName: "Disposable medium parcel", lengthCm: 45, widthCm: 35, heightCm: 25, maximumWeightKg: 15 },
    { stableKey: "LARGE", displayName: "Disposable large parcel", lengthCm: 70, widthCm: 50, heightCm: 40, maximumWeightKg: 30 },
  ] as const) {
    const priorParcel = await prisma.parcelProfileVersion.findFirst({ where: { stableKey: parcel.stableKey }, orderBy: { versionNumber: "desc" } });
    await saveParcelProfile(maker.id, { ...parcel, status: "ACTIVE", effectiveFrom: new Date().toISOString(), effectiveTo: null, expectedVersion: priorParcel?.versionNumber ?? 0, reason: "Synthetic browser limits only; no production dimensional or packing approval implied." });
  }

  const latest = Math.max(0, ...(await listDeliveryMatrices()).map((item) => item.version));
  const draft = await saveDeliveryMatrix(maker.id, { expectedVersion: latest, reason: "Disposable browser matrix; this amount is synthetic test data.", effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveTo: null, rules: [{ key: "DISPOSABLE_BROWSER_ANY", sizeClass: "ANY", minDistanceKm: 0, maxDistanceKm: 50, province: "Gauteng", regionId: region.id, storeId: null, fee: "23.45", highRiskSurcharge: "0.00", minimumFee: "23.45", maximumFee: "23.45" }] });
  const row = () => prisma.systemSetting.findUniqueOrThrow({ where: { key: `production_marketplace_delivery_matrix_v${draft.version}` } });
  await actOnDeliveryMatrix(checker.id, { version: draft.version, expectedUpdatedAt: (await row()).updatedAt.toISOString(), action: "APPROVE", reason: "Independent disposable fixture review; not production approval." });
  await actOnDeliveryMatrix(checker.id, { version: draft.version, expectedUpdatedAt: (await row()).updatedAt.toISOString(), action: "ACTIVATE", reason: "Activate only the isolated browser fixture matrix." });

  const hasSystemSettingFindUnique = typeof (prisma.systemSetting as { findUnique?: unknown } | undefined)?.findUnique === "function";
  const globalPolicyRevision = hasSystemSettingFindUnique ? await getGlobalCommercePolicyRevision() : 1;

  for (const slug of ["e2e-store", "e2e-other-store"]) {
    // Contact details are part of the same synthetic merchant checkout authority.
    // This function has already verified the disposable database identity.
    const initialStore = await prisma.store.update({ where: { slug }, data: {
      contactName: "Synthetic store contact", contactPhone: "+27820001234", contactEmail: `${slug}@ktcouriers.local`,
    } });
    await prisma.storeSellerLegalIdentity.create({ data: { storeId: initialStore.id, publicReference: `DISPOSABLE-SELLER-${slug}`, identityVersion: "disposable-v1", legalName: "Disposable browser seller; not a production legal entity", vatRegistrationStatus: "NOT_REGISTERED", status: "APPROVED", effectiveFrom: new Date("2026-01-01") } });
    // Activate store commission BEFORE reading store.commerceReadinessRevision and
    // creating the checkout certificate, since activation bumps readiness revision.
    await createSyntheticStoreCommission(initialStore.id, initialStore.slug, maker.id, checker.id, slug === "e2e-other-store");
    const store = await prisma.store.findUniqueOrThrow({ where: { slug } });
    // Synthetic browser stores satisfy the same public checkout/listing
    // certificate as real merchants, only inside the isolated E2E database.
    const pickup = await prisma.address.findFirstOrThrow({
      where: { id: store.defaultPickupAddressId!, storeId: store.id, type: "PICKUP" },
    });
    const syntheticRef = `disposable-e2e-${slug}`;
    await prisma.storeCheckoutCertification.create({ data: {
      storeId: store.id, pickupAddressId: pickup.id,
      pickupFingerprint: pickupCertificationFingerprint(pickup),
      coverageRegionId: region.id,
      serviceSignature: createHash("sha256").update(syntheticRef).digest("hex"),
      routeEvidenceReference: `${syntheticRef}:route`,
      routeEvidenceDigest: createHash("sha256").update(`${syntheticRef}:route`).digest("hex"),
      checkoutEvidenceReference: `${syntheticRef}:checkout`,
      checkoutEvidenceDigest: createHash("sha256").update(`${syntheticRef}:checkout`).digest("hex"),
      evidenceType: REAL_CHECKOUT_PROOF_EVIDENCE_TYPE,
      engineProofReference: `${syntheticRef}:engine`,
      engineProofDigest: createHash("sha256").update(`${syntheticRef}:engine`).digest("hex"),
      engineProofSuiteSha: STORE_CHECKOUT_ENGINE_PROOF_SUITE_SHA,
      sourceCommerceReadinessRevision: (store as { commerceReadinessRevision?: number }).commerceReadinessRevision ?? 1,
      globalPolicyRevision,
      proofOfferReference: slug === "e2e-store" ? "CO-E2E64GB" : "CO-RESIDUAL-one",
      proofPriceVersionReference: slug === "e2e-store" ? "prc_64gb" : "PRICE-RESIDUAL-one",
      preparedByUserId: maker.id, approvedByUserId: checker.id,
      // The full isolated browser suite may run for two hours, plus setup.
      // Keep only these synthetic certificates valid for that bounded run.
      status: "APPROVED", approvedAt: new Date(), expiresAt: new Date(Date.now() + 4 * 3_600_000),
      reviewNote: "Synthetic isolated browser certificate only, not a real route or payment acceptance.",
    } });
    if (typeof (prisma as { storefrontStoreDocument?: { upsert?: unknown } }).storefrontStoreDocument?.upsert === "function") {
      await rebuildStorefrontStoreDocument(store.id);
    }
  }
  for (const documentType of ["TERMS_OF_SERVICE", "PRIVACY_NOTICE", "REFUND_POLICY"]) {
    const document = await createLegalDocumentDraft({ actorUserId: maker.id, documentType, jurisdiction: "ZA", version: "disposable-browser-v1", content: `Disposable ${documentType} content. This fixture is not production legal approval.` });
    await publishLegalDocumentVersion({ actorUserId: checker.id, publicReference: String(document.publicReference), operationId: `disposable-legal-${documentType}`, effectiveAt: new Date("2026-01-01") });
  }
  if (!await loadSignupAgreement()) throw new Error("Disposable legal signup agreements were not published with valid current evidence.");
}
