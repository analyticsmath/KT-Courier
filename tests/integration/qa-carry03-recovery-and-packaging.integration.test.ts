import { createHash, randomInt, randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";
import { installSystemPermissionDefaults } from "@/lib/auth/permission-bootstrap";
import { catalogPublicReference } from "@/lib/catalog/catalog-normalization";
import { CatalogMediaIntakeService, PrismaCatalogMediaRepository } from "@/lib/services/catalog-media-intake.service";
import { DeterministicCatalogMediaStorageAdapter } from "@/lib/catalog/media/deterministic-catalog-media-storage-adapter";
import { createStoreInventoryLocation } from "@/lib/services/catalog-inventory-location.service";
import { createStoreCatalogListingDraft } from "@/lib/services/catalog-listing-draft.service";
import { moderateCatalogOffer, moderateCatalogProduct } from "@/lib/services/catalog-moderation.service";
import { transitionStoreCatalogOffer } from "@/lib/services/store-offer.service";
import { submitStoreCatalogProduct } from "@/lib/services/catalog-product.service";
import { publishApprovedCatalogListing } from "@/lib/services/catalog-listing-publication.service";
import { createLegalDocumentDraft, publishLegalDocumentVersion, retireLegalDocumentVersion } from "@/lib/services/legal-documents.service";
import { activateCommissionPlan, approveCommissionPlan, createCommissionPlan, submitCommissionPlan } from "@/lib/services/commission-plan.service";
import { setStoreStatus } from "@/lib/services/admin-stores.service";
import { approveStoreCheckoutCertification, prepareStoreCheckoutCertificationFromPreflight } from "@/lib/admin/store-checkout-certification.service";
import { diagnoseStoreOffersSellability } from "@/lib/admin/store-offer-diagnostics.service";
import { createPublicQuote } from "@/lib/client-platform/delivery.service";
import { createOrder } from "@/lib/services/orders.service";
import { acceptDispatchAssignment, offerAssignment } from "@/lib/services/dispatch-assignment.service";
import { Prisma, CompanyProfileVersionStatus, DeliveryType, DriverAvailability, DriverStatus, OrderStatus, UserRole, UserStatus } from "@prisma/client";
import { createOrResolveCart, addCartLine } from "@/lib/marketplace-checkout/cart-mutation.service";
import { resolveMarketplaceCartLine } from "@/lib/marketplace-checkout/cart.service";
import { createPrismaMarketplaceCartRepository } from "@/lib/marketplace-checkout/prisma-cart-repository";
import {
  beginMarketplaceReservation,
  createMarketplaceCheckout,
  prepareMarketplacePayment,
  updateMarketplaceCheckoutAddress,
  updateMarketplaceCheckoutContact,
} from "@/lib/marketplace-checkout/checkout.service";
import {
  executeMarketplaceCheckoutAcknowledgement,
  executeMarketplaceCheckoutReview,
  executeMarketplaceDeliveryQuotes,
} from "@/lib/marketplace-checkout/composition-root";
import { resolveMarketplaceLegalEvidence } from "@/lib/marketplace-checkout/legal-evidence";
import { createPrismaMarketplaceSettlementRepository } from "@/lib/marketplace-checkout/prisma-marketplace-settlement.repository";
import { settleMarketplaceStoreOrder } from "@/lib/marketplace-checkout/settlement.service";
import {
  acceptMarketplaceStoreOrder,
  beginStoreOrderReview,
  confirmStoreOrderLineAvailability,
  createMarketplaceDeliveryBridge,
  generateStoreOrderPickupChallenge,
  initializeMarketplaceStoreOrderOperations,
  markStoreOrderReadyForHandoff,
  startStoreOrderPreparation,
  verifyStoreOrderPickupHandoff,
} from "@/lib/store-orders/store-order.service";
import { prepareOrderPayment } from "@/lib/services/payment-preparation.service";
import { createProviderCheckoutSession } from "@/lib/services/payment-provider-session.service";
import { recoverPaystackAttemptViaVerify } from "@/lib/services/paystack-verify-recovery.service";
import { recordQaSimulatedDriverLocation } from "@/lib/services/driver-location-evidence.service";
import { recordDriverDeliveryResponsibility } from "@/lib/services/shipping-obligations.service";
import { completeDelivery } from "@/lib/services/delivery-execution.service";
import { generateAndSendDeliveryOtp, getTestIssuedDeliveryOtp } from "@/lib/services/delivery-otp.service";
import { transitionOrderStatusInTx } from "@/lib/services/order-status.service";
import { produceDriverSettlement } from "@/lib/services/driver-settlement-producer.service";
import { activateOwnerSelectedCourierTariffs, MARKETPLACE_COURIER_TARIFF_POLICY_KEY } from "@/lib/marketplace-checkout/courier-tariff-policy";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { enrollQaAcceptancePrincipal, getQaAcceptanceDashboard, startQaAcceptanceRun, updateQaAcceptanceRunLifecycle } from "@/lib/qa-acceptance/service";
import { ensureQaPlatformSandboxAccountsInTx } from "@/lib/qa-acceptance/ledger";
import { prepareQaSettlementRecovery, reviewQaSettlementRecovery } from "@/lib/qa-acceptance/settlement-recovery";
import { recordQaSyntheticPackageDraft, reviewAndActivateQaSyntheticPackaging } from "@/lib/qa-acceptance/synthetic-packaging";
import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";
import type { AuthenticatedUser } from "@/types/domain";
import { createDriver, uniqueTag } from "./phase7-5-fixtures";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: vi.fn() }),
}));

vi.mock("@/lib/maps/geocode.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/maps/geocode.service")>();
  return {
    ...actual,
    geocodeSouthAfricanAddress: vi.fn(async (addr: { line1?: string | null }) => addr.line1 === "22 Rivonia Road"
      ? { latitude: -26.1076, longitude: 28.0567 }
      : { latitude: -26.2041, longitude: 28.0473 }),
    reverseGeocodeSouthAfricanProvince: vi.fn(async () => "Gauteng" as const),
  };
});

vi.mock("@/lib/maps/routes.service", () => ({
  calculateRoute: vi.fn(async () => ({
    ok: true as const,
    route: {
      distanceMeters: 6400,
      durationSeconds: 900,
      provider: "TEST_QA_ROUTE",
      routeSummary: "Kaventra Sandton -> Marshalltown",
    },
  })),
}));

const reqHash = (label: string) => createHash("sha256").update(label).digest("hex");

function toAuth(row: { id: string; email: string; name: string | null; role: UserRole; status: UserStatus }): AuthenticatedUser {
  return { id: row.id, email: row.email, name: row.name ?? "QA Actor", role: row.role, status: row.status };
}

describe("P2-CARRY-03: QARUN-CECE2F84E4B2 70/30 R178+R50 settlement recovery & Kaventra synthetic packaging E2E", { timeout: 120_000 }, () => {
  const tag = uniqueTag("c03").replace(/[^a-z0-9]/gi, "").slice(0, 12).toLowerCase();
  const settingKeysToClean: string[] = [];
  const createdPlanIds: string[] = [];
  const createdProfileIds: string[] = [];
  const createdLegalReferences: string[] = [];
  let previousActiveCompanyProfileIds: string[] = [];
  let createdRegionId: string | null = null;
  let createdServiceId: string | null = null;
  let createdPolicyId: string | null = null;
  let createdMethodPolicyId: string | null = null;
  let qaRunId: string | null = null;

  let admin1!: AuthenticatedUser;
  let admin2!: AuthenticatedUser;
  let qaCustomer!: AuthenticatedUser;
  let kaventraOwner!: AuthenticatedUser;
  let commOwner!: AuthenticatedUser;
  let qaDriver!: Awaited<ReturnType<typeof createDriver>>;
  let qaStoreId!: string;
  let commStoreId!: string;
  let categoryId!: string;
  let productTypeId!: string;
  let spaceBlack!: { offerRef: string; variantRef: string; productId: string };
  let silverDraft!: { offerRef: string; variantRef: string; productId: string; offerId: string; version: number; priceVersionRef: string; productVersion: number };
  let commOffer!: { offerRef: string; variantRef: string; productId: string };

  beforeAll(async () => {
    requireDisposableStoreSettlementDatabase();
    process.env.QA_ACCEPTANCE_LANE_ENABLED = "true";
    process.env.PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED = "true";
    process.env.PAYSTACK_ACCEPTANCE_SANDBOX_SECRET_KEY = ["sk", "test", randomUUID().replaceAll("-", "")].join("_");
    process.env.PAYSTACK_ACCEPTANCE_SANDBOX_PUBLIC_KEY = "pk_test_qa_carry03_isolated_1234";
    process.env.NEXT_PUBLIC_APP_URL = "https://www.ktcouriers.com";
    process.env.PAYMENT_APP_ORIGIN = "https://www.ktcouriers.com";
    process.env.KT_LOCAL_CHECKOUT_VALIDATION = "true";
    process.env.NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

    await installSystemPermissionDefaults(prisma);
    await prisma.$transaction(async (tx) => {
      const pw = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" }, tx);
      await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }, tx);
      await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }, tx);
      await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-COMMISSION-REVENUE-ZAR", purpose: "PLATFORM_REVENUE", category: "REVENUE", currency: "ZAR" }, tx);
    });
    for (const spec of [
      { stableKey: "SMALL", displayName: "Small Parcel", l: 30, w: 20, h: 10, kg: 5 },
      { stableKey: "MEDIUM", displayName: "Medium Parcel", l: 45, w: 35, h: 25, kg: 15 },
      { stableKey: "LARGE", displayName: "Large Parcel", l: 70, w: 50, h: 40, kg: 30 },
    ] as const) {
      await prisma.parcelProfileVersion.upsert({
        where: { stableKey_versionNumber: { stableKey: spec.stableKey, versionNumber: 1 } },
        create: {
          stableKey: spec.stableKey,
          displayName: spec.displayName,
          versionNumber: 1,
          status: "ACTIVE",
          lengthCm: spec.l,
          widthCm: spec.w,
          heightCm: spec.h,
          maximumWeightKg: spec.kg,
          effectiveFrom: new Date(Date.now() - 60_000),
          createdByUserId: "system",
        },
        update: { status: "ACTIVE" },
      });
    }
    const [a1, a2, cust, kav, comm] = await Promise.all([
      prisma.user.create({ data: { email: `${tag}-a1@ktcouriers.local`, name: "Carry03 Admin 1", role: UserRole.SUPER_ADMIN, status: UserStatus.ACTIVE, emailVerifiedAt: new Date() } }),
      prisma.user.create({ data: { email: `${tag}-a2@ktcouriers.local`, name: "Carry03 Admin 2", role: UserRole.SUPER_ADMIN, status: UserStatus.ACTIVE, emailVerifiedAt: new Date() } }),
      prisma.user.create({ data: { email: `${tag}-cust@ktcouriers.local`, name: "Carry03 QA Customer", role: UserRole.CUSTOMER, status: UserStatus.ACTIVE, emailVerifiedAt: new Date(), phone: "+27820001001" } }),
      prisma.user.create({ data: { email: `${tag}-kav@ktcouriers.local`, name: "Carry03 Kaventra Owner", role: UserRole.STORE, status: UserStatus.ACTIVE, emailVerifiedAt: new Date(), phone: "+27820001002" } }),
      prisma.user.create({ data: { email: `${tag}-comm@ktcouriers.local`, name: "Carry03 Comm Owner", role: UserRole.STORE, status: UserStatus.ACTIVE, emailVerifiedAt: new Date(), phone: "+27820001003" } }),
    ]);
    admin1 = toAuth(a1);
    admin2 = toAuth(a2);
    qaCustomer = toAuth(cust);
    kaventraOwner = toAuth(kav);
    commOwner = toAuth(comm);

    const region = await prisma.deliveryRegion.create({
      data: { name: `JHB Carry03 ${tag}`, slug: `jhb-c03-${tag}`, city: "Johannesburg", province: "Gauteng", coverageMode: "RADIUS", centerLat: "-26.2041000", centerLng: "28.0473000", coverageRadiusKm: "40.00", maxDistanceKm: "45.00", displayOrder: -20, active: true, pricingEnabled: true },
    });
    createdRegionId = region.id;

    qaDriver = await createDriver(`${tag}-drv`, region.id);
    await prisma.driverProfile.update({
      where: { id: qaDriver.profile.id },
      data: {
        active: true,
        status: DriverStatus.ACTIVE,
        onboardingStatus: "APPROVED",
        approvedAt: new Date(),
        availability: DriverAvailability.AVAILABLE,
        isQaAcceptance: true,
      },
    });

    const activeProfiles = await prisma.companyProfileVersion.findMany({ where: { status: CompanyProfileVersionStatus.ACTIVE }, select: { id: true } });
    previousActiveCompanyProfileIds = activeProfiles.map((p) => p.id);
    if (previousActiveCompanyProfileIds.length > 0) {
      await prisma.companyProfileVersion.updateMany({ where: { id: { in: previousActiveCompanyProfileIds } }, data: { status: CompanyProfileVersionStatus.RETIRED } });
    }
    const maxProf = await prisma.companyProfileVersion.aggregate({ _max: { versionNumber: true } });
    const prof = await prisma.companyProfileVersion.create({
      data: {
        publicReference: `CMP-${tag.toUpperCase()}`,
        versionNumber: (maxProf._max.versionNumber ?? 0) + 1,
        legalName: "KT COURIERS (PTY) LTD",
        tradingName: "KT Couriers",
        registrationNumber: "2024/475266/07",
        supportEmail: "support@ktcouriers.com",
        telephoneNumbers: ["067 815 5245"],
        physicalAddress: { line1: "45 Commissioner Street", city: "Johannesburg", country: "South Africa" },
        status: CompanyProfileVersionStatus.ACTIVE,
        createdByUserId: admin1.id,
        activatedByUserId: admin2.id,
        effectiveAt: new Date(Date.now() - 60_000),
      },
    });
    createdProfileIds.push(prof.id);

    for (const docType of ["TERMS_OF_SERVICE", "PRIVACY_NOTICE", "REFUND_POLICY"] as const) {
      const existing = await prisma.legalDocumentVersion.findFirst({ where: { documentType: docType, jurisdiction: "ZA", publicationStatus: "PUBLISHED" } });
      if (!existing) {
        const draft = await createLegalDocumentDraft({ actorUserId: admin1.id, documentType: docType, version: `c03-${tag}`, jurisdiction: "ZA", content: `KT Couriers QA ${docType}` });
        const publicRef = String(draft.publicReference);
        await publishLegalDocumentVersion({ actorUserId: admin2.id, publicReference: publicRef, operationId: randomUUID(), effectiveAt: new Date(Date.now() - 60_000) });
        createdLegalReferences.push(publicRef);
      }
    }

    const latestSvc = await prisma.deliveryServiceDefinition.findFirst({ where: { stableKey: "CLIENT_ECONOMY" }, orderBy: { versionNumber: "desc" } });
    const svc = await prisma.deliveryServiceDefinition.create({
      data: {
        stableKey: "CLIENT_ECONOMY",
        versionNumber: (latestSvc?.versionNumber ?? 0) + 1,
        displayName: "Economy",
        status: "ACTIVE",
        effectiveFrom: new Date(Date.now() - 60_000),
        createdByUserId: admin1.id,
        pricingPolicy: {
          stableKey: "CLIENT_ECONOMY",
          displayName: "Economy",
          active: true,
          turnaround: "3-4 business days",
          provinces: ["Gauteng"],
          regionIds: [],
          tariffs: {
            SMALL: { baseFee: "89.00", perKmRate: "0.00", maximumWeightKg: 5, minimumCharge: null },
            MEDIUM: { baseFee: "129.00", perKmRate: "0.00", maximumWeightKg: 15, minimumCharge: null },
            LARGE: { baseFee: "179.00", perKmRate: "0.00", maximumWeightKg: 30, minimumCharge: null },
          },
          expectedVersion: latestSvc?.versionNumber ?? 0,
          reason: "Carry03 Economy R89",
        },
        coveragePolicy: { provinces: ["Gauteng"], regionIds: [] },
        slaMetadata: { turnaround: "3-4 business days" },
      },
    });
    createdServiceId = svc.id;
    const existingTariffPolicy = await prisma.systemSetting.findUnique({ where: { key: MARKETPLACE_COURIER_TARIFF_POLICY_KEY } });
    if (!existingTariffPolicy) {
      await activateOwnerSelectedCourierTariffs(admin1.id);
      settingKeysToClean.push(MARKETPLACE_COURIER_TARIFF_POLICY_KEY);
    }

    const opPolicy = await prisma.storeOrderOperationalPolicy.create({
      data: {
        publicReference: `SOP-${tag.toUpperCase()}`,
        name: `Carry03 Policy ${tag}`,
        versionNumber: 1,
        status: "ACTIVE",
        acceptanceWindowSeconds: 900,
        customerDecisionWindowSeconds: 900,
        maximumPrepMinutes: 60,
        maximumPrepExtensionMinutes: 30,
        maximumIssueCount: 3,
        maximumSubstitutionProposalsPerLine: 2,
        effectiveFrom: new Date(Date.now() - 60_000),
        approvedByUserId: admin2.id,
        activatedAt: new Date(),
      },
    });
    createdPolicyId = opPolicy.id;

    const qaStore = await prisma.store.create({
      data: {
        ownerUserId: kaventraOwner.id,
        name: "Kaventra Tech Supply",
        slug: `kaventra-${tag}`,
        status: "ACTIVE",
        isQaAcceptance: true,
        contactName: "Synthetic store contact", contactEmail: kaventraOwner.email,
        contactPhone: "+27820001002",
        addressLine1: "22 Rivonia Road",
        addressLine2: "Sandton",
        city: "Sandton",
        province: "Gauteng",
        postalCode: "2196",
        operatingHours: DEFAULT_STORE_OPERATING_HOURS,
      },
    });
    qaStoreId = qaStore.id;
    const qaPickup = await prisma.address.create({
      data: { storeId: qaStore.id, type: "PICKUP", isDefault: true, line1: "22 Rivonia Road", line2: "Sandton", city: "Sandton", province: "Gauteng", postalCode: "2196", country: "South Africa", latitude: "-26.1076000", longitude: "28.0567000", placeId: `place_${tag}` },
    });
    await prisma.store.update({ where: { id: qaStore.id }, data: { defaultPickupAddressId: qaPickup.id } });
    await prisma.storeSellerLegalIdentity.create({
      data: { storeId: qaStore.id, publicReference: `SID-${tag}`, identityVersion: "QA_V1", legalName: "Kaventra Tech Supply (Pty) Ltd", tradingName: "Kaventra Tech Supply", vatRegistrationStatus: "NOT_REGISTERED", invoiceClassification: "RECEIPT", status: "APPROVED", effectiveFrom: new Date(Date.now() - 60_000) },
    });

    const kavPlan = await createCommissionPlan({
      subjectType: "MARKETPLACE_STORE_ORDER",
      scopeKey: `STORE:${qaStore.id}`,
      basisType: "ORDER_SUBTOTAL",
      effectiveFrom: new Date(Date.now() - 3600_000).toISOString(),
      calculationVersion: `kav-8pct-${tag}`,
      rules: [{ ruleCode: "KAV_8PCT", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 800, priority: 1 }],
      actorUserId: admin1.id,
      operationId: randomUUID(),
    });
    await submitCommissionPlan(kavPlan.id, admin1.id, randomUUID());
    await approveCommissionPlan(kavPlan.id, admin2.id, randomUUID());
    await activateCommissionPlan(kavPlan.id, admin2.id, randomUUID());
    createdPlanIds.push(kavPlan.id);

    const commStore = await prisma.store.create({
      data: { ownerUserId: commOwner.id, name: `Comm Store ${tag}`, slug: `comm-${tag}`, status: "ACTIVE", contactName: "Synthetic store contact", contactPhone: "+27820001234", contactEmail: commOwner.email },
    });
    commStoreId = commStore.id;

    const cat = await prisma.catalogCategory.create({
      data: { publicReference: catalogPublicReference("CC"), name: `C03 Tech ${tag}`, slug: `c03-tech-${tag}`, path: `/c03-tech-${tag}`, depth: 0, status: "ACTIVE", createdByUserId: admin1.id, updatedByUserId: admin1.id },
    });
    categoryId = cat.id;
    const pt = await prisma.productTypeDefinition.create({
      data: { publicReference: catalogPublicReference("PT"), code: `C03_${tag.toUpperCase()}`, name: `C03 Hardware ${tag}`, versionNumber: 1, status: "ACTIVE", attributeSchema: { attributes: [] }, variantSchema: {}, complianceSchema: { requirements: [] }, searchFacetSchema: {}, createdByUserId: admin1.id },
    });
    productTypeId = pt.id;

    const createOffer = async (storeId: string, ownerId: string, sku: string, title: string, publish: boolean) => {
      const loc = await createStoreInventoryLocation(storeId, ownerId, { name: `${sku} Loc`, operationId: randomUUID() });
      const intake = new CatalogMediaIntakeService(new PrismaCatalogMediaRepository(), new DeterministicCatalogMediaStorageAdapter());
      const png = await sharp({ create: { width: 400, height: 400, channels: 3, background: { r: 20, g: 30, b: 40 } } }).png().toBuffer();
      const intent = await intake.createUploadIntent({ actorUserId: ownerId, ownerType: "STORE", storeId, purpose: "PRODUCT_IMAGE", declaredMimeType: "image/png", declaredByteSize: png.length, operationId: randomUUID() });
      await intake.receiveUploadBytes({ actorUserId: ownerId, storeId, uploadReference: intent.upload.publicReference, operationId: randomUUID(), bytes: png });
      const media = await intake.completeUpload({ actorUserId: ownerId, storeId, uploadReference: intent.upload.publicReference, operationId: randomUUID() });
      const draft = await createStoreCatalogListingDraft(storeId, ownerId, {
        operationId: randomUUID(),
        product: { scope: "STORE_PRIVATE", productTypeDefinitionId: productTypeId, primaryCategoryId: categoryId, title, description: "Kaventra test product", condition: "NEW", attributeValues: {}, complianceValues: {} },
        variants: [],
        storeSku: sku,
        price: { amount: "299.00", currency: "ZAR", priceIncludesTax: false, effectiveFrom: new Date(Date.now() - 60_000).toISOString() },
        openingStock: 10,
        inventoryLocationPublicReference: loc.publicReference,
        modifiers: [],
        media: [{ assetPublicReference: media.asset.publicReference, altText: title, displayOrder: 0, primary: true, variantAssociation: "PRODUCT" }],
      });
      const offerRef = draft.offers[0]!.publicReference;
      const offerRow = await prisma.storeCatalogOffer.findUniqueOrThrow({ where: { publicReference: offerRef }, select: { id: true, productId: true, version: true } });
      const subP = await submitStoreCatalogProduct(storeId, draft.publicReference, ownerId, { version: draft.version, operationId: randomUUID() });
      const appP = await moderateCatalogProduct(subP.id, admin1.id, "APPROVE", { version: subP.version, operationId: randomUUID(), reasonCode: "C03" });
      if (!publish) {
        return { offerRef, variantRef: draft.variants[0]!.publicReference, productId: offerRow.productId, offerId: offerRow.id, version: offerRow.version, priceVersionRef: draft.offers[0]!.priceVersions[0]!.publicReference, productVersion: appP.version };
      }
      const subO = await transitionStoreCatalogOffer(storeId, offerRef, ownerId, "SUBMITTED", { version: offerRow.version, operationId: randomUUID() });
      const appO = await moderateCatalogOffer(subO.id, admin1.id, "APPROVE", { version: subO.version, operationId: randomUUID(), reasonCode: "C03" });
      await publishApprovedCatalogListing(appO.id, admin2.id, { version: appO.version, productVersion: appP.version, priceVersionReference: draft.offers[0]!.priceVersions[0]!.publicReference, operationId: randomUUID(), reasonCode: "C03" });
      return { offerRef, variantRef: draft.variants[0]!.publicReference, productId: offerRow.productId, offerId: offerRow.id, version: appO.version, priceVersionRef: draft.offers[0]!.priceVersions[0]!.publicReference, productVersion: appP.version };
    };

    spaceBlack = await createOffer(qaStore.id, kaventraOwner.id, `SB-${tag}`, "Kaventra Space Black USB-C", true);
    silverDraft = await createOffer(qaStore.id, kaventraOwner.id, `SL-${tag}`, "Kaventra Silver USB-C", false);
    commOffer = await createOffer(commStore.id, commOwner.id, `CM-${tag}`, "Comm Item", true);
  });

  afterAll(async () => {
    if (qaRunId) {
      await updateQaAcceptanceRunLifecycle({ actorUserId: admin1.id, runId: qaRunId, action: "ARCHIVE_AND_TEARDOWN", reason: "Carry03 teardown" }).catch(() => {});
    }
    await prisma.storefrontProductDocument.updateMany({ where: { storeId: { in: [qaStoreId, commStoreId].filter(Boolean) } }, data: { status: "WITHDRAWN", searchable: false, indexable: false } }).catch(() => {});
    await prisma.storefrontStoreDocument.updateMany({ where: { storeId: { in: [qaStoreId, commStoreId].filter(Boolean) } }, data: { publicStatus: "WITHDRAWN", publishedOfferCount: 0 } }).catch(() => {});
    if (settingKeysToClean.length) await prisma.systemSetting.deleteMany({ where: { key: { in: settingKeysToClean } } }).catch(() => {});
    if (createdPlanIds.length) await prisma.commissionPlan.updateMany({ where: { id: { in: createdPlanIds } }, data: { status: "RETIRED" } }).catch(() => {});
    if (createdPolicyId) await prisma.storeOrderOperationalPolicy.updateMany({ where: { id: createdPolicyId }, data: { status: "RETIRED" } }).catch(() => {});
    if (createdMethodPolicyId) await prisma.paymentMethodPolicy.updateMany({ where: { id: createdMethodPolicyId }, data: { status: "RETIRED" } }).catch(() => {});
    if (createdServiceId) await prisma.deliveryServiceDefinition.updateMany({ where: { id: createdServiceId }, data: { status: "RETIRED" } }).catch(() => {});
    for (const ref of createdLegalReferences) {
      await retireLegalDocumentVersion({ actorUserId: admin2.id, publicReference: ref, operationId: randomUUID() }).catch(() => {});
    }
    if (createdProfileIds.length) await prisma.companyProfileVersion.updateMany({ where: { id: { in: createdProfileIds } }, data: { status: CompanyProfileVersionStatus.RETIRED } }).catch(() => {});
    if (previousActiveCompanyProfileIds.length) await prisma.companyProfileVersion.updateMany({ where: { id: { in: previousActiveCompanyProfileIds } }, data: { status: CompanyProfileVersionStatus.ACTIVE } }).catch(() => {});
    if (createdRegionId) await prisma.deliveryRegion.updateMany({ where: { id: createdRegionId }, data: { active: false, pricingEnabled: false } }).catch(() => {});
    await prisma.$disconnect();
  });

  it("settles QARUN two R89 delivered courier orders under 70/30 (R178) preserving R50 probe, and executes Issue #40 Kaventra packaging -> checkout -> bridge -> POD -> earnings", async () => {
    await enrollQaAcceptancePrincipal({ actorUserId: admin1.id, userIdentifier: qaCustomer.id, role: "CUSTOMER", label: "Carry03 QA Customer" });
    await enrollQaAcceptancePrincipal({ actorUserId: admin1.id, userIdentifier: kaventraOwner.id, role: "VENDOR", storeIdentifier: qaStoreId, label: "Kaventra Tech Supply" });
    await enrollQaAcceptancePrincipal({ actorUserId: admin1.id, userIdentifier: qaDriver.user.id, role: "DRIVER", label: "Carry03 QA Driver" });
    const run = await startQaAcceptanceRun({ actorUserId: admin1.id, title: `Carry03 QARUN ${tag}`, storeId: qaStoreId, customerUserId: qaCustomer.id, driverProfileId: qaDriver.profile.id });
    qaRunId = run.id;
    const baseline = (await getQaAcceptanceDashboard()).reconciliation.balanceBreakdown;
    const change = (current: string, prior: string) => new Prisma.Decimal(current).sub(prior).toFixed(2);

    // 1. Seed 2 historical R89 delivered QA courier orders + R50 separate Paystack sandbox probe (= R228 clearing & held)
    const histCompletedAt = [new Date("2026-11-27T13:36:42.192Z"), new Date("2026-11-27T11:34:35.668Z")];
    const histOrders: Array<{ orderId: string; orderNumber: string; assignmentId: string; completedAt: Date }> = [];
    const createdMethodPolicy = await prisma.paymentMethodPolicy.create({
      data: {
        deliveryServiceId: "CLIENT_ECONOMY",
        orderType: "PARCEL_DOCUMENT",
        provinceScope: ["Gauteng"],
        versionNumber: 1,
        status: "ACTIVE",
        mode: "DIGITAL",
        effectiveFrom: new Date(Date.now() - 3600_000),
        createdByUserId: admin1.id,
      },
    });
    createdMethodPolicyId = createdMethodPolicy.id;
    for (let i = 0; i < 2; i++) {
      const q = await createPublicQuote({
        serviceKey: "CLIENT_ECONOMY",
        parcelSize: "SMALL",
        weightKg: "1.0",
        pickupAddress: { line1: "22 Rivonia Road", suburb: "Sandton", city: "Sandton", province: "Gauteng", postalCode: "2196" },
        dropoffAddress: { line1: "45 Commissioner Street", suburb: "Central", city: "Johannesburg", province: "Gauteng", postalCode: "2001" },
      });
      expect(q.total).toBe("89.00");
      const bookingInput = ((await prisma.pricingQuote.findUniqueOrThrow({ where: { id: q.id } })).metadata as { bookingInput: Record<string, unknown> }).bookingInput;
      const ord = await prisma.$transaction(async (tx) => {
        await tx.pricingQuote.update({ where: { id: q.id }, data: { ownerId: qaCustomer.id, ownerType: "CUSTOMER" } });
        return createOrder(qaCustomer, { deliveryType: bookingInput.deliveryType as DeliveryType, pickupAddress: bookingInput.pickupAddress as Parameters<typeof createOrder>[1]["pickupAddress"], dropoffAddress: bookingInput.dropoffAddress as Parameters<typeof createOrder>[1]["dropoffAddress"], actualWeightKg: "1.0", pricingQuoteId: q.id, recipientName: "QA Recip", recipientPhone: "+27820001001", parcelDescription: `Hist ${i}`, parcelCount: 1, paymentMethod: "DIGITAL_ONLY" }, false, tx, undefined, { isQaAcceptance: true, qaAcceptanceRunId: run.id });
      });
      vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
        const b = JSON.parse(String(init?.body ?? "{}")) as { reference: string };
        return new Response(JSON.stringify({ status: true, message: "OK", data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, access_code: `ac_${b.reference}`, reference: b.reference } }), { status: 200, headers: { "Content-Type": "application/json" } });
      }));
      const prep = await prepareOrderPayment(qaCustomer, { orderId: ord.id, idempotencyKey: `${tag}-h${i}-prep` });
      const pay = await prisma.payment.findUniqueOrThrow({ where: { publicReference: prep.publicReference } });
      expect(pay.isQaAcceptance).toBe(true);
      const sess = await createProviderCheckoutSession({ id: qaCustomer.id }, { paymentId: pay.id, provider: "PAYSTACK", idempotencyKey: `${tag}-h${i}-sess` });
      const rec = await recoverPaystackAttemptViaVerify({
        attemptId: sess.attempt.id,
        trigger: "carry03_hist_verify",
        clientOverride: { verifyTransaction: vi.fn().mockResolvedValue({ id: randomInt(100_000, 999_999), status: "success", reference: sess.attempt.merchantReference, amount: 8900, currency: "ZAR" }) } as never,
      });
      expect(rec.recovered).toBe(true);
      await prisma.order.update({ where: { id: ord.id }, data: { status: OrderStatus.DELIVERED } });
      const assign = await prisma.orderAssignment.create({ data: { orderId: ord.id, driverProfileId: qaDriver.profile.id, status: "COMPLETED", assignedByAdminId: admin1.id, assignedAt: new Date(histCompletedAt[i]!.getTime() - 120_000), acceptedAt: new Date(histCompletedAt[i]!.getTime() - 90_000), completedAt: histCompletedAt[i]!, version: 2 } });
      await prisma.orderAssignmentEvent.create({ data: { assignmentId: assign.id, orderId: ord.id, driverProfileId: qaDriver.profile.id, eventType: "ASSIGNMENT_COMPLETED", actorUserId: qaDriver.user.id, actorRole: "DRIVER" } });
      await prisma.orderOperationalEvent.create({ data: { orderId: ord.id, assignmentId: assign.id, driverProfileId: qaDriver.profile.id, eventType: "DELIVERY_COMPLETED", actorRole: "DRIVER", actorUserId: qaDriver.user.id, statusBefore: OrderStatus.IN_TRANSIT, statusAfter: OrderStatus.DELIVERED } });
      await prisma.proofOfDelivery.create({ data: { orderId: ord.id, assignmentId: assign.id, driverProfileId: qaDriver.profile.id, method: "ADMIN_MANUAL", recipientName: "QA Recip", deliveredAt: histCompletedAt[i]!, createdByUserId: admin1.id, createdByRole: "SUPER_ADMIN" } });
      settingKeysToClean.push(`qa_settlement_recovery:${ord.id}`);
      histOrders.push({ orderId: ord.id, orderNumber: ord.orderNumber, assignmentId: assign.id, completedAt: histCompletedAt[i]! });
    }

    // Separate R50 Paystack sandbox probe receipt in platform-sandbox-acceptance -> total clearing = 228.00, held = 228.00
    const probeJournal = await prisma.$transaction(async (tx) => {
      const sb = await ensureQaPlatformSandboxAccountsInTx(tx);
      const j = await postLedgerJournalWithinTransaction(tx, {
        idempotencyKey: `qa-probe-${tag}`,
        type: "EXTERNAL_PAYMENT_RECEIPT",
        currency: "ZAR",
        sourceReference: `SANDBOX_PROBE:${tag}`,
        memo: "Separate R50 Paystack sandbox verification probe",
        actor: { kind: "USER", userId: admin1.id },
        entries: [
          { accountId: sb.cashClearing.id, direction: "DEBIT", amount: "50.00", lineCode: "SANDBOX-CASH-CLEARING" },
          { accountId: sb.fundsHeld.id, direction: "CREDIT", amount: "50.00", lineCode: "SANDBOX-FUNDS-HELD" },
        ],
      });
      await tx.paystackSandboxVerification.create({
        data: {
          reference: `PSV-${tag.toUpperCase()}`,
          attemptReference: `psva_${tag}`,
          idempotencyKey: `psvi_${tag}`,
          actorUserId: admin1.id,
          payerEmail: admin1.email,
          releaseSha: "2".repeat(40),
          amountCents: 5000,
          currency: "ZAR",
          status: "SUCCEEDED",
          providerDomain: "test",
          providerReference: `psref_${tag}`,
          providerTransactionId: "990001",
          ledgerJournalId: j.id,
          verifiedAt: new Date("2026-11-27T10:00:00.000Z"),
        },
      });
      return j;
    });
    expect(probeJournal.id).toBeTruthy();

    const preDash = await getQaAcceptanceDashboard();
    expect(change(preDash.reconciliation.balanceBreakdown.clearingBalanceZar, baseline.clearingBalanceZar)).toBe("228.00");
    expect(change(preDash.reconciliation.balanceBreakdown.heldBalanceZar, baseline.heldBalanceZar)).toBe("228.00");
    expect(change(preDash.reconciliation.balanceBreakdown.unsettledPaidCourierHeldZar, baseline.unsettledPaidCourierHeldZar)).toBe("178.00");
    expect(change(preDash.reconciliation.balanceBreakdown.sandboxProbesTotalZar, baseline.sandboxProbesTotalZar)).toBe("50.00");

    // Approve future 70/30 QA:COURIER_ORDER plan (30% platform commission / 70% driver) WITHOUT backdating!
    const courierPlan = await createCommissionPlan({
      subjectType: "COURIER_ORDER",
      scopeKey: "QA:COURIER_ORDER",
      basisType: "ORDER_TOTAL",
      effectiveFrom: new Date(Date.now() + 200).toISOString(),
      calculationVersion: `qa-70-30-${tag}`,
      rules: [{ ruleCode: "PLATFORM_30PCT", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 3000, priority: 1 }],
      actorUserId: admin1.id,
      operationId: randomUUID(),
    });
    await submitCommissionPlan(courierPlan.id, admin1.id, randomUUID());
    await approveCommissionPlan(courierPlan.id, admin2.id, randomUUID());
    const activeCourierPlan = await activateCommissionPlan(courierPlan.id, admin2.id, randomUUID());
    createdPlanIds.push(activeCourierPlan.id);
    await new Promise((resolve) => setTimeout(resolve, 250));

    for (const h of histOrders) {
      const prep = await prepareQaSettlementRecovery({ actorUserId: admin1.id, orderId: h.orderId, planPublicReference: activeCourierPlan.publicReference, reason: `Dual-control QARUN recovery for ${h.orderNumber}` });
      const res = await reviewQaSettlementRecovery({ actorUserId: admin2.id, orderId: h.orderId, expectedVersion: prep.version, action: "APPROVE", reason: `Approve R89 70/30 recovery for ${h.orderNumber}`, settleImmediately: true });
      expect(res.recovery.status).toBe("CONSUMED");
      const replay = await produceDriverSettlement(h.orderId);
      expect(replay.replayed).toBe(true);
    }

    const histEarnings = await prisma.driverEarning.findMany({ where: { orderId: { in: histOrders.map((o) => o.orderId) } } });
    expect(histEarnings).toHaveLength(2);
    for (const e of histEarnings) {
      expect(e.amount.toFixed(2)).toBe("62.30");
      expect(e.attributedCommissionAmount.toFixed(2)).toBe("26.70");
    }
    const postHistDash = await getQaAcceptanceDashboard();
    expect(change(postHistDash.reconciliation.balanceBreakdown.clearingBalanceZar, baseline.clearingBalanceZar)).toBe("228.00");
    expect(change(postHistDash.reconciliation.balanceBreakdown.heldBalanceZar, baseline.heldBalanceZar)).toBe("50.00");
    expect(change(postHistDash.reconciliation.balanceBreakdown.settledCourierGrossZar, baseline.settledCourierGrossZar)).toBe("178.00");
    expect(change(postHistDash.reconciliation.balanceBreakdown.sandboxProbesTotalZar, baseline.sandboxProbesTotalZar)).toBe("50.00");
    expect(change(postHistDash.reconciliation.balanceBreakdown.unsettledPaidCourierHeldZar, baseline.unsettledPaidCourierHeldZar)).toBe("0.00");
    for (const h of histOrders) {
      const assign = await prisma.orderAssignment.findUniqueOrThrow({ where: { id: h.assignmentId } });
      expect(assign.completedAt?.toISOString()).toBe(h.completedAt.toISOString());
    }

    // 2. Kaventra Space Black (PUBLISHED) & Silver (DRAFT->PUBLISHED) synthetic packaging -> checkout -> bridge -> POD -> earnings
    await setStoreStatus(qaStoreId, "ACTIVE", { actorUserId: admin1.id, reason: "Keep Kaventra QA store active" });
    await expect(recordQaSyntheticPackageDraft({ actorUserId: admin1.id, runId: run.id, storeId: commStoreId, offerReference: commOffer.offerRef, lengthCm: 15, widthCm: 10, heightCm: 5, weightKg: 0.25, reason: "Reject comm store" })).rejects.toMatchObject({ code: "QA_ISOLATION_VIOLATION" });

    const subSilver = await transitionStoreCatalogOffer(qaStoreId, silverDraft.offerRef, kaventraOwner.id, "SUBMITTED", { version: silverDraft.version, operationId: randomUUID() });
    const appSilver = await moderateCatalogOffer(subSilver.id, admin1.id, "APPROVE", { version: subSilver.version, operationId: randomUUID(), reasonCode: "C03" });
    await publishApprovedCatalogListing(appSilver.id, admin2.id, { version: appSilver.version, productVersion: silverDraft.productVersion, priceVersionReference: silverDraft.priceVersionRef, operationId: randomUUID(), reasonCode: "C03" });

    for (const targetOffer of [spaceBlack.offerRef, silverDraft.offerRef]) {
      const pkgDraft = await recordQaSyntheticPackageDraft({ actorUserId: admin1.id, runId: run.id, storeId: qaStoreId, offerReference: targetOffer, lengthCm: 15, widthCm: 10, heightCm: 5, weightKg: 0.25, reason: `Synthetic QA package for ${targetOffer}` });
      settingKeysToClean.push(`production_marketplace_trusted_packages_v${pkgDraft.version}`);
      const pkgApp = await reviewAndActivateQaSyntheticPackaging({ actorUserId: admin2.id, version: pkgDraft.version, expectedUpdatedAt: pkgDraft.updatedAt, action: "APPROVE", reason: "Approve synthetic QA box" });
      await reviewAndActivateQaSyntheticPackaging({ actorUserId: admin2.id, version: pkgApp.version, expectedUpdatedAt: pkgApp.updatedAt, action: "ACTIVATE", reason: "Activate synthetic QA box" });
    }

    const diag = await diagnoseStoreOffersSellability(qaStoreId);
    expect(diag?.sellableCount).toBe(2);

    const certDraft = await prepareStoreCheckoutCertificationFromPreflight(qaStoreId, admin1.id, "Carry03 cert");
    await approveStoreCheckoutCertification(qaStoreId, admin2.id, certDraft.revision);

    const custOwner = { type: "CUSTOMER" as const, userId: qaCustomer.id };
    const cartRepo = createPrismaMarketplaceCartRepository();
    let cart = await createOrResolveCart(cartRepo, custOwner, () => cartRepo.create(custOwner));
    const sel = await resolveMarketplaceCartLine({ offerReference: spaceBlack.offerRef, variantReference: spaceBlack.variantRef, quantity: 1, modifiers: [] }, undefined, { qaUserId: qaCustomer.id });
    cart = (await addCartLine(cartRepo, { cartId: cart.id, owner: custOwner, mutation: { operationId: `${tag}:cart`, requestHash: reqHash(`${tag}:cart`), expectedVersion: cart.version }, selection: sel })).cart;

    const chk = await createMarketplaceCheckout({ cartReference: cart.publicReference, owner: custOwner });
    const chkRow = await prisma.marketplaceCheckout.findUniqueOrThrow({ where: { id: chk.id } });
    const c1 = await updateMarketplaceCheckoutContact({ reference: chk.publicReference, owner: custOwner, operation: { operationId: `${tag}:ct`, requestHash: reqHash(`${tag}:ct`), expectedVersion: chkRow.version }, contact: { recipientName: "QA Buyer", email: qaCustomer.email, phone: "+27820001001", preferredContactMethod: "EMAIL" } });
    const c2 = await updateMarketplaceCheckoutAddress({ reference: chk.publicReference, owner: custOwner, operation: { operationId: `${tag}:ad`, requestHash: reqHash(`${tag}:ad`), expectedVersion: c1.version }, address: { recipientName: "QA Buyer", line1: "45 Commissioner Street", suburb: "Central", city: "Johannesburg", province: "Gauteng", postalCode: "2001" } });
    await executeMarketplaceDeliveryQuotes({ reference: chk.publicReference, owner: custOwner, expectedVersion: c2.version });
    const rev = await executeMarketplaceCheckoutReview({ reference: chk.publicReference, owner: custOwner, operationId: `${tag}:rv`, requestHash: reqHash(`${tag}:rv`), expectedVersion: c2.version });
    const revRow = await prisma.marketplaceCheckout.findUniqueOrThrow({ where: { id: chk.id }, select: { version: true } });
    const legal = await resolveMarketplaceLegalEvidence();
    const ack = await executeMarketplaceCheckoutAcknowledgement({ reference: chk.publicReference, owner: custOwner, operationId: `${tag}:ak`, requestHash: reqHash(`${tag}:ak`), expectedVersion: revRow.version, reviewVersion: rev.reviewVersion, commercialFingerprint: rev.commercialFingerprint, acknowledgedTotalReference: rev.grandTotal, termsVersion: legal.termsVersion, privacyVersion: legal.privacyVersion, refundPolicyReferences: [...legal.refundPolicyReferences] });
    await beginMarketplaceReservation({ reference: chk.publicReference, owner: custOwner, expectedVersion: ack.checkoutVersion, operationId: `${tag}:rs`, requestHash: reqHash(`${tag}:rs`) });
    const resRow = await prisma.marketplaceCheckout.findUniqueOrThrow({ where: { id: chk.id }, select: { version: true } });

    vi.stubGlobal("fetch", vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body ?? "{}")) as { reference: string };
      return new Response(JSON.stringify({ status: true, message: "OK", data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, access_code: `ac_${b.reference}`, reference: b.reference } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const prepPay = await prepareMarketplacePayment({ reference: chk.publicReference, owner: custOwner, expectedVersion: resRow.version, operationId: `${tag}:py`, requestHash: reqHash(`${tag}:py`) });
    const payRow = await prisma.payment.findUniqueOrThrow({ where: { publicReference: prepPay.paymentReference }, include: { attempts: true } });
    await recoverPaystackAttemptViaVerify({
      attemptId: payRow.attempts[0]!.id,
      trigger: "carry03_verify",
      clientOverride: { verifyTransaction: vi.fn().mockResolvedValue({ id: randomInt(100_000, 999_999), status: "success", reference: payRow.attempts[0]!.merchantReference, amount: Math.round(Number(prepPay.amount) * 100), currency: "ZAR" }) } as never,
    });

    const mktOrder = await prisma.marketplaceOrder.findUniqueOrThrow({ where: { checkoutId: chk.id }, include: { storeOrders: { include: { lines: true } } } });
    const storeOrder = mktOrder.storeOrders[0]!;
    const settled = await settleMarketplaceStoreOrder(
      { marketplaceStoreOrderReference: storeOrder.publicReference, operationId: `${tag}:settle` },
      createPrismaMarketplaceSettlementRepository(),
    );
    expect(settled.storeEarningReference).toBeTruthy();
    await initializeMarketplaceStoreOrderOperations({ storeOrderReference: storeOrder.publicReference, operationId: `${tag}:so-init`, requestHash: reqHash(`${tag}:so-init`) });
    await beginStoreOrderReview({ storeOrderReference: storeOrder.publicReference, actorUserId: kaventraOwner.id, operationId: `${tag}:so-rev`, requestHash: reqHash(`${tag}:so-rev`) });
    await confirmStoreOrderLineAvailability({ storeOrderReference: storeOrder.publicReference, orderLineId: storeOrder.lines[0]!.id, actorUserId: kaventraOwner.id, availableQuantity: 1, operationId: `${tag}:so-avail`, requestHash: reqHash(`${tag}:so-avail`) });
    await acceptMarketplaceStoreOrder({ storeOrderReference: storeOrder.publicReference, actorUserId: kaventraOwner.id, preparationMinutes: 10, pickupInstructions: "Counter", operationId: `${tag}:so-acc`, requestHash: reqHash(`${tag}:so-acc`) });
    const bridged = await createMarketplaceDeliveryBridge({ storeOrderReference: storeOrder.publicReference, actorUserId: kaventraOwner.id, operationId: `${tag}:so-bridge`, requestHash: reqHash(`${tag}:so-bridge`) });
    if (!("courierOrderReference" in bridged) || typeof bridged.courierOrderReference !== "string") {
      throw new Error("Expected bridged courierOrderReference.");
    }
    const courierOrder = await prisma.order.findUniqueOrThrow({ where: { orderNumber: bridged.courierOrderReference } });
    await startStoreOrderPreparation({ storeOrderReference: storeOrder.publicReference, actorUserId: kaventraOwner.id, operationId: `${tag}:so-prep`, requestHash: reqHash(`${tag}:so-prep`) });
    await markStoreOrderReadyForHandoff({ storeOrderReference: storeOrder.publicReference, actorUserId: kaventraOwner.id, operationId: `${tag}:so-ready`, requestHash: reqHash(`${tag}:so-ready`) });
    const offerRes = await offerAssignment(admin1.id, courierOrder.id, { driverProfileId: qaDriver.profile.id, reasonCode: "QA_CARRY03_DISPATCH" });
    await acceptDispatchAssignment(qaDriver.profile.id, offerRes.id, { expectedVersion: offerRes.version });
    const handoff = await generateStoreOrderPickupChallenge({ storeOrderReference: storeOrder.publicReference, actorUserId: kaventraOwner.id, operationId: `${tag}:so-chal`, requestHash: reqHash(`${tag}:so-chal`) });
    await verifyStoreOrderPickupHandoff({
      storeOrderReference: storeOrder.publicReference,
      driverUserId: qaDriver.user.id,
      driverProfileId: qaDriver.profile.id,
      pickupCode: (handoff as unknown as { pickupCode: string }).pickupCode,
      packageEvidence: { packageCount: 1 },
      operationId: `${tag}:so-handoff`,
      requestHash: reqHash(`${tag}:so-handoff`),
    });
    await prisma.$transaction((tx) =>
      transitionOrderStatusInTx(tx, {
        orderId: courierOrder.id,
        fromStatus: OrderStatus.PICKED_UP,
        toStatus: OrderStatus.IN_TRANSIT,
        actorUserId: qaDriver.user.id,
        actorRole: "DRIVER",
        source: `tr:${tag}`,
        context: { actorIsAssignedDriver: true, hasAcceptedAssignment: true },
      }),
    );
    const verRow = await prisma.orderAssignment.findUniqueOrThrow({ where: { id: offerRes.id }, select: { version: true } });
    await recordQaSimulatedDriverLocation(offerRes.id, qaDriver.profile.id, qaDriver.user.id, { operationId: randomUUID(), assignmentVersion: verRow.version, mode: "QA_SIMULATED" });
    await recordDriverDeliveryResponsibility({ assignmentId: offerRes.id, driverProfileId: qaDriver.profile.id, driverUserId: qaDriver.user.id, assignmentVersion: verRow.version, reportType: "SAFETY_CHECK", operationId: randomUUID() });
    await recordDriverDeliveryResponsibility({ assignmentId: offerRes.id, driverProfileId: qaDriver.profile.id, driverUserId: qaDriver.user.id, assignmentVersion: verRow.version, reportType: "LAWFUL_TRANSPORT_CONFIRMATION", operationId: randomUUID() });
    const otpOut = await generateAndSendDeliveryOtp(offerRes.id, qaDriver.profile.id, qaDriver.user.id, { operationId: randomUUID(), assignmentVersion: verRow.version, stage: "DELIVERY" });
    if (!otpOut.ok) throw new Error(otpOut.error);
    const otp = getTestIssuedDeliveryOtp(otpOut.otpId);
    const delivered = await completeDelivery(offerRes.id, qaDriver.profile.id, qaDriver.user.id, { operationId: randomUUID(), assignmentVersion: verRow.version, otpCode: otp, recipientName: "QA Buyer", recipientPhone: "+27820001001", publicNote: "Carry03 QA delivered", driverNote: "QA desktop test", confirmDelivery: true });
    expect(delivered.ok).toBe(true);
    if (delivered.ok) expect(delivered.assignment.orderStatus).toBe("DELIVERED");

    const drvSettlement = await produceDriverSettlement(courierOrder.id);
    expect(drvSettlement.publicReference).toBeTruthy();

    const [storeEarn, mktDrvEarn] = await Promise.all([
      prisma.storeEarning.findUniqueOrThrow({ where: { publicReference: settled.storeEarningReference } }),
      prisma.driverEarning.findFirstOrThrow({ where: { orderId: courierOrder.id } }),
    ]);
    expect(storeEarn.storeId).toBe(qaStoreId);
    expect(storeEarn.isQaAcceptance).toBe(true);
    expect(storeEarn.amount.toFixed(2)).toBe("275.08");
    expect(storeEarn.attributedCommissionAmount.toFixed(2)).toBe("23.92");
    expect(mktDrvEarn.isQaAcceptance).toBe(true);
  });
});
