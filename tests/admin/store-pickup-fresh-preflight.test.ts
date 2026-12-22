import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";
import { computeStorePickupFingerprint } from "@/lib/admin/store-pickup-fingerprint";
import { REAL_CHECKOUT_PROOF_EVIDENCE_TYPE } from "@/lib/admin/store-checkout-proof-constants";
const mocks = vi.hoisted(() => ({ store: vi.fn(), route: vi.fn(), revision: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { store: { findUnique: mocks.store } } }));
vi.mock("@/lib/admin/store-representative-route", () => ({ checkStoreRepresentativeRoute: mocks.route }));
vi.mock("@/lib/admin/commerce-readiness-revision", () => ({ getGlobalCommercePolicyRevision: mocks.revision }));
import { getStorePickupOperationalPreflight } from "@/lib/admin/store-pickup-preflight.service";
const pickup = { id: "pickup", storeId: "store", type: "PICKUP", line1: "123 Fixture Road", suburb: "Rosebank", city: "Johannesburg", province: "Gauteng", postalCode: "2196", country: "ZA", latitude: -26.2, longitude: 28.04 };
const certificate = { status: "APPROVED", approvedAt: new Date(Date.now()-1000), expiresAt: new Date(Date.now()+60000), approvedByUserId: "reviewer", preparedByUserId: "maker", pickupAddressId: pickup.id, pickupFingerprint: computeStorePickupFingerprint(pickup), sourceCommerceReadinessRevision: 1, globalPolicyRevision: 1, evidenceType: REAL_CHECKOUT_PROOF_EVIDENCE_TYPE, coverageRegionId: "region", serviceSignature: createHash("sha256").update(JSON.stringify(["svc:1"])).digest("hex"), routeEvidenceDigest: "a".repeat(64), checkoutEvidenceDigest: "b".repeat(64), engineProofDigest: "c".repeat(64) };
const options = {
  coordinateResolver: async () => ({ latitude: pickup.latitude, longitude: pickup.longitude }),
  zoneChecker: async () => ({ matched: true, regionId: "region", regionName: "Fixture region", withinMaxDistance: true, warningMessage: null, calculationType: "geometric_haversine" as const }),
  serviceCatalogLoader: async () => [{ id: "svc", version: 1, active: true, provinces: ["Gauteng"], regionIds: ["region"] }],
};
const record = () => ({ id: "store", status: "ACTIVE", contactName: "Fixture contact", contactPhone: "+27820001234", contactEmail: "fixture@example.test", operatingHours: DEFAULT_STORE_OPERATING_HOURS, commerceReadinessRevision: 1, defaultPickupAddress: pickup, savedAddresses: [pickup], checkoutCertification: certificate });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.store.mockImplementation(async () => record());
  mocks.revision.mockResolvedValue(1);
  mocks.route.mockResolvedValue({ verified: true, checkedAt: "2026-12-23T00:00:00Z" });
});
describe("save-time store route and checkout diagnostics", () => {
  it("does not substitute a current certificate for a road route when the provider is unavailable", async () => {
    mocks.route.mockResolvedValueOnce({ verified: false, checkedAt: "2026-12-23T00:00:01Z" });
    const result = await getStorePickupOperationalPreflight("store", options);
    expect(result).toMatchObject({ checkoutCertified: true, routeVerified: false, stage: "INCOMPLETE", blockers: ["DESTINATION_ROUTE_UNVERIFIED"] });
    expect(mocks.route).toHaveBeenCalledOnce();
    expect(result?.pickupFingerprint).toBe(certificate.pickupFingerprint);
  });
  it("reports fresh route readiness without replacing independent review", async () => {
    mocks.store.mockResolvedValueOnce({ ...record(), checkoutCertification: null });
    const result = await getStorePickupOperationalPreflight("store", options);
    expect(result).toMatchObject({ checkoutCertified: false, routeVerified: true, stage: "PICKUP_AREA_READY", blockers: [], outstandingChecks: ["CHECKOUT_NOT_TESTED"] });
  });
  it("never reports an old certificate as current after a pickup or policy revision changes", async () => {
    mocks.store.mockResolvedValueOnce({ ...record(), commerceReadinessRevision: 2 });
    expect((await getStorePickupOperationalPreflight("store", options))?.checkoutCertified).toBe(false);
    mocks.store.mockResolvedValueOnce({ ...record(), defaultPickupAddress: { ...pickup, line1: "124 Fixture Road" } });
    expect((await getStorePickupOperationalPreflight("store", options))?.checkoutCertified).toBe(false);
  });
});
