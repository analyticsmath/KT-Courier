import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";
import { beforeEach, expect, test, vi } from "vitest";
const dependencies = vi.hoisted(() => ({
  storeFindUnique: vi.fn(),
  certificationFindUnique: vi.fn(),
  sellerIdentityFindFirst: vi.fn(),
  operationalPolicyFindFirst: vi.fn(),
  commissionPlanFindMany: vi.fn(),
  systemSettingFindUnique: vi.fn(),
  queryRaw: vi.fn(),
  storeUpsert: vi.fn(),
  projectionFindUnique: vi.fn(),
  readinessNotice: vi.fn(),
  initialReadinessNotice: vi.fn(),
}));
vi.mock("@/lib/notifications/store-readiness-notice", () => ({ recordStoreReadinessLossInTx: dependencies.readinessNotice, recordStoreInitialReadinessNoticeInTx: dependencies.initialReadinessNotice }));
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
      work({
        store: { findUnique: dependencies.storeFindUnique },
        storeCheckoutCertification: { findUnique: dependencies.certificationFindUnique },
        storeSellerLegalIdentity: { findFirst: dependencies.sellerIdentityFindFirst },
        storeOrderOperationalPolicy: { findFirst: dependencies.operationalPolicyFindFirst },
        commissionPlan: { findMany: dependencies.commissionPlanFindMany },
        subscriptionEntitlementGrant: { findFirst: async () => null },
        systemSetting: { findUnique: dependencies.systemSettingFindUnique },
        $queryRaw: dependencies.queryRaw,
        storefrontStoreDocument: { upsert: dependencies.storeUpsert, findUnique: dependencies.projectionFindUnique },
      }),
    store: { findUnique: dependencies.storeFindUnique },
    storeCheckoutCertification: { findUnique: dependencies.certificationFindUnique },
    storeSellerLegalIdentity: { findFirst: dependencies.sellerIdentityFindFirst },
    storeOrderOperationalPolicy: { findFirst: dependencies.operationalPolicyFindFirst },
    commissionPlan: { findMany: dependencies.commissionPlanFindMany },
        subscriptionEntitlementGrant: { findFirst: async () => null },
    systemSetting: { findUnique: dependencies.systemSettingFindUnique },
    $queryRaw: dependencies.queryRaw,
    storefrontStoreDocument: { upsert: dependencies.storeUpsert, findUnique: dependencies.projectionFindUnique },
  },
}));
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { pickupCertificationFingerprint } from "@/lib/admin/store-checkout-certification.service";
import { REAL_CHECKOUT_PROOF_EVIDENCE_TYPE } from "@/lib/admin/store-checkout-proof-constants";

const pickup = {
  id: "pickup", storeId: "store", type: "PICKUP", isDefault: true,
  line1: "10 Main Road", line2: "Sandton", city: "Johannesburg",
  province: "Gauteng", country: "South Africa", postalCode: "2196",
  latitude: -26.1, longitude: 28.05,
};

const validCert = () => ({
  status: "APPROVED",
  evidenceType: REAL_CHECKOUT_PROOF_EVIDENCE_TYPE,
  pickupAddressId: pickup.id,
  pickupFingerprint: pickupCertificationFingerprint(pickup),
  preparedByUserId: "admin-one",
  approvedByUserId: "admin-two",
  approvedAt: new Date(Date.now() - 60_000),
  expiresAt: new Date(Date.now() + 86_400_000),
  routeEvidenceDigest: "a".repeat(64),
  checkoutEvidenceDigest: "b".repeat(64),
  engineProofDigest: "c".repeat(64),
  proofOfferReference: "OFF-1",
  proofPriceVersionReference: "PRC-1",
  sourceCommerceReadinessRevision: 1,
  globalPolicyRevision: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  dependencies.certificationFindUnique.mockResolvedValue(null);
  dependencies.projectionFindUnique.mockResolvedValue(null);
  dependencies.sellerIdentityFindFirst.mockResolvedValue({
    status: "APPROVED",
    effectiveFrom: new Date(Date.now() - 60_000),
    effectiveUntil: null,
  });
  dependencies.operationalPolicyFindFirst.mockResolvedValue({
    status: "ACTIVE",
    effectiveFrom: new Date(Date.now() - 60_000),
    effectiveUntil: null,
  });
  dependencies.commissionPlanFindMany.mockResolvedValue([{ id: "cp-1", publicReference: "CP-1", versionNumber: 1, subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: "STORE:store", status: "ACTIVE", currency: "ZAR", basisType: "ORDER_SUBTOTAL", calculationVersion: "v1", createdByUserId: "maker", approvedByUserId: "checker", approvedAt: new Date(Date.now()-60000), effectiveFrom: new Date(Date.now()-60000), effectiveUntil: null, rules: [{ id: "rule", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 800 }] }]);
  dependencies.systemSettingFindUnique.mockResolvedValue({ value: { version: 1 } });
});

test("store service publishes a privacy-minimised projection only with a complete saved pickup AND reviewed checkout", async () => {
  dependencies.certificationFindUnique.mockResolvedValue(validCert());
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 1, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  await rebuildStorefrontStoreDocument("store");
  const create = dependencies.storeUpsert.mock.calls[0][0].create;
  expect(create).toMatchObject({ publicStatus: "ACTIVE", publishedOfferCount: 1 });
  expect(JSON.stringify(create)).not.toMatch(/address|phone|email/i);
});

test("store service keeps a store with no saved pickup out of the public storefront", async () => {
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 1, updatedAt: new Date(), defaultPickupAddress: null, savedAddresses: [] });
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  dependencies.storeUpsert.mockClear();
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE", publishedOfferCount: 1 });
});

test("legacy ACTIVE with a complete pickup still cannot be publicly Live without independent checkout approval", async () => {
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 1, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });
});

test("expired independent checkout certification cannot republish merchant as Live", async () => {
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 1, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  dependencies.certificationFindUnique.mockResolvedValue({
    ...validCert(),
    approvedAt: new Date(Date.now() - 86_400_000),
    expiresAt: new Date(Date.now() - 1000),
  });
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });
});

test("store service keeps a store ineligible when approved seller identity or active operational policy is missing", async () => {
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 1, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  dependencies.certificationFindUnique.mockResolvedValue(validCert());

  dependencies.sellerIdentityFindFirst.mockResolvedValueOnce(null);
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });

  dependencies.storeUpsert.mockClear();
  dependencies.operationalPolicyFindFirst.mockResolvedValueOnce(null);
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });
});

test("store service marks store ineligible on revision drift, missing commission plan, or zero sellable offers", async () => {
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 2, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.queryRaw.mockResolvedValue([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: true }]);
  dependencies.certificationFindUnique.mockResolvedValue(validCert());
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });

  dependencies.storeUpsert.mockClear();
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", status: "ACTIVE", commerceReadinessRevision: 1, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.commissionPlanFindMany.mockResolvedValueOnce([]);
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });

  dependencies.storeUpsert.mockClear();
  dependencies.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ categoryPublicReference: "CC-1", fulfilmentMode: "COURIER_DELIVERY", stocked: false }]);
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.storeUpsert.mock.calls[0][0].create).toMatchObject({ publicStatus: "INELIGIBLE" });
});


test("atomically records one actionable notice when an actual live store loses checkout readiness", async () => {
  dependencies.storeFindUnique.mockResolvedValue({ id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", ownerUserId: "owner", status: "ACTIVE", isQaAcceptance: false, commerceReadinessRevision: 2, updatedAt: new Date(), defaultPickupAddress: pickup, savedAddresses: [pickup] });
  dependencies.certificationFindUnique.mockResolvedValue(validCert());
  dependencies.projectionFindUnique.mockResolvedValueOnce({ publicStatus: "ACTIVE", projectionVersion: 5 });
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.readinessNotice).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    storeId: "store", ownerUserId: "owner", projectionVersion: 6,
    reasons: expect.arrayContaining(["Store catalog, pricing, pickup, or commercial readiness changed since certification"]),
  });
  expect(dependencies.storeUpsert.mock.calls[0][0].update.publicStatus).toBe("INELIGIBLE");
  dependencies.projectionFindUnique.mockResolvedValueOnce({ publicStatus: "INELIGIBLE", projectionVersion: 6 });
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.readinessNotice).toHaveBeenCalledTimes(1);
});

test("initial approved but incomplete store receives a first setup notice; QA remains isolated", async () => {
  const row = { id: "store", slug: "tea-store", name: "Tea Store", operatingHours: DEFAULT_STORE_OPERATING_HOURS, contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", ownerUserId: "owner", status: "ACTIVE", commerceReadinessRevision: 2, updatedAt: new Date(), defaultPickupAddress: null, savedAddresses: [] };
  dependencies.storeFindUnique.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, isQaAcceptance: true });
  await rebuildStorefrontStoreDocument("store");
  dependencies.projectionFindUnique.mockResolvedValueOnce({ publicStatus: "ACTIVE", projectionVersion: 5 });
  await rebuildStorefrontStoreDocument("store");
  expect(dependencies.readinessNotice).not.toHaveBeenCalled();
  expect(dependencies.initialReadinessNotice).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
    storeId: "store", ownerUserId: "owner", projectionVersion: 1,
  }));
});
