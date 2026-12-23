import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ create: vi.fn(), submit: vi.fn(), approve: vi.fn(), activate: vi.fn(), certify: vi.fn(), contact: vi.fn(), commission: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  $queryRaw: async () => [{ database: "kt_phase75_e2e", role: "kt_phase75_e2e" }],
  user: { findUniqueOrThrow: async () => ({ id: "maker" }), create: async () => ({ id: "checker" }) },
  deliveryRegion: { findUniqueOrThrow: async () => ({ id: "region" }) },
  deliveryServiceDefinition: { findFirst: async () => null }, parcelProfileVersion: { findFirst: async () => null },
  systemSetting: { findUniqueOrThrow: async () => ({ updatedAt: new Date("2026-01-01") }) },
  store: { update: f.contact, findUniqueOrThrow: async ({ where }: { where: { slug: string } }) => ({ id: where.slug, slug: where.slug, defaultPickupAddressId: `${where.slug}-pickup` }) },
  address: { findFirstOrThrow: async ({ where }: { where: { storeId: string } }) => ({
    id: `${where.storeId}-pickup`, storeId: where.storeId, type: "PICKUP", line1: "10 Test Lane",
    line2: "Central", city: "Johannesburg", province: "Gauteng", postalCode: "2001",
    country: "South Africa", latitude: -26.2041, longitude: 28.0473, placeId: "disposable-map-evidence",
  }) },
  legalDocumentVersion: { findFirst: async ({ where }: { where: { documentType: string } }) => {
    const content = `Disposable ${where.documentType} content. This fixture is not production legal approval.`;
    return { id: where.documentType, publicReference: where.documentType, version: "disposable-browser-v1", content, contentHash: createHash("sha256").update(content).digest("hex"), publishedAt: new Date("2026-01-01"), publishedByUserId: "checker" };
  } },
  storeCheckoutCertification: { create: f.certify },
  storeSellerLegalIdentity: { create: vi.fn() },
} }));
vi.mock("@/lib/client-platform/delivery.service", () => ({ saveDeliveryConfiguration: vi.fn() }));
vi.mock("@/lib/commercial/parcel-profiles", () => ({ saveParcelProfile: vi.fn() }));
vi.mock("@/lib/marketplace-checkout/delivery-policy-configuration", () => ({ saveDeliveryMatrix: async () => ({ version: 1 }), actOnDeliveryMatrix: vi.fn(), listDeliveryMatrices: async () => [] }));
vi.mock("@/lib/services/commission-plan.service", () => ({ createCommissionPlan: f.commission, submitCommissionPlan: vi.fn(), approveCommissionPlan: vi.fn(), activateCommissionPlan: vi.fn() }));
vi.mock("@/lib/services/legal-documents.service", () => ({ createLegalDocumentDraft: async () => ({ publicReference: "legal" }), publishLegalDocumentVersion: vi.fn() }));
vi.mock("@/lib/store-orders/operational-policy.service", () => ({ createStoreOrderOperationalPolicy: f.create, submitStoreOrderOperationalPolicy: f.submit, approveStoreOrderOperationalPolicy: f.approve, activateStoreOrderOperationalPolicy: f.activate }));
import { createDisposableCheckoutAuthorities } from "@/scripts/e2e-checkout-authorities";
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("browser checkout fulfilment prerequisite", () => {
  it("finishes normal independent policy approval and activation during isolated bootstrap", async () => {
    vi.stubEnv("KT_RUNTIME_ENV", "e2e"); vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DATABASE_URL", "postgresql://kt_phase75_e2e@localhost/kt_phase75_e2e");
    vi.stubEnv("KT_NETWORK_DISABLED", "true");
    vi.stubEnv("KT_LOCAL_CHECKOUT_VALIDATION", "true");
    vi.stubEnv("KT_LOCAL_STOREFRONT_VALIDATION", "true");
    vi.stubEnv("PAYSTACK_MODE", "test");
    vi.stubEnv("PAYSTACK_SECRET_KEY", `sk_test_${randomUUID().replaceAll("-", "")}`);
    f.create.mockResolvedValue({ publicReference: "disposable-fulfilment" });
    f.contact.mockImplementation(async ({ where, data }: { where: { slug: string }; data: Record<string, string> }) => ({ id: where.slug, slug: where.slug, ...data }));
    f.commission.mockResolvedValue({ id: "commission" });
    await createDisposableCheckoutAuthorities();
    expect(f.commission).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: "STORE:e2e-store", rules: [expect.objectContaining({ calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 800 })] }));
    expect(f.commission).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: "STORE:e2e-other-store", rules: [expect.objectContaining({ calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 5000 })] }));
    expect(f.contact).toHaveBeenCalledWith(expect.objectContaining({ where: { slug: "e2e-store" }, data: expect.objectContaining({ contactName: expect.any(String), contactPhone: expect.any(String), contactEmail: "e2e-store@ktcouriers.local" }) }));
    expect(f.contact.mock.invocationCallOrder[0]).toBeLessThan(f.certify.mock.invocationCallOrder[0]);
    // A fixture must meet the same pickup-backed certification shape that
    // production checkout requires; fake approvals must never skip that gate.
    expect(f.certify).toHaveBeenCalledTimes(2);
    const certificates = f.certify.mock.calls.map(([call]) => call.data);
    expect(new Set(certificates.map((certificate) => certificate.storeId))).toEqual(
      new Set(["e2e-store", "e2e-other-store"]),
    );
    for (const certificate of certificates) {
      expect(certificate).toEqual(expect.objectContaining({
        pickupAddressId: expect.any(String),
        pickupFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        status: "APPROVED",
        preparedByUserId: "maker",
        approvedByUserId: "checker",
      }));
      expect(certificate.preparedByUserId).not.toBe(certificate.approvedByUserId);
    }
    expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ substitutionMode: "CUSTOMER_APPROVAL_REQUIRED", effectiveFrom: new Date("2026-01-01") }));
    expect(f.submit).toHaveBeenCalledWith("disposable-fulfilment");
    expect(f.approve).toHaveBeenCalledWith({ publicReference: "disposable-fulfilment", approvedByUserId: "checker" });
    expect(f.activate).toHaveBeenCalledWith({ publicReference: "disposable-fulfilment", activatedByUserId: "maker" });
    expect(f.create.mock.invocationCallOrder[0]).toBeLessThan(f.submit.mock.invocationCallOrder[0]);
    expect(f.submit.mock.invocationCallOrder[0]).toBeLessThan(f.approve.mock.invocationCallOrder[0]);
    expect(f.approve.mock.invocationCallOrder[0]).toBeLessThan(f.activate.mock.invocationCallOrder[0]);
  });
  it("does not create or activate policies when the fixture guard rejects the environment", async () => {
    vi.stubEnv("KT_RUNTIME_ENV", "production"); vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "postgresql://owner@remote.invalid/production");
    await expect(createDisposableCheckoutAuthorities()).rejects.toThrow("isolated browser database");
    expect(f.create).not.toHaveBeenCalled(); expect(f.activate).not.toHaveBeenCalled();
  });
});
