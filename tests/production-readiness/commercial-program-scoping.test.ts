import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  deliveryServiceDefinition: { count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  deliveryRegion: { findMany: vi.fn() },
  parcelProfile: { findMany: vi.fn() },
  commissionPlan: { findMany: vi.fn() },
  subscriptionPlanVersion: { count: vi.fn() },
  promoterProgramVersion: { count: vi.fn() },
  advertisingRateCardVersion: { count: vi.fn() },
  paymentMethodPolicy: { findMany: vi.fn() },
  systemSetting: { findUnique: vi.fn() },
  operationalProcessorRun: { findFirst: vi.fn() },
  notificationEventRoute: { findMany: vi.fn() },
  notificationEventRouteVersion: { findMany: vi.fn() },
  notificationTemplateVersion: { findMany: vi.fn() },
  notificationRecipientPolicyVersion: { findMany: vi.fn() },
  productionAcceptanceRecord: { findMany: vi.fn() },
  retentionPolicyVersion: { findMany: vi.fn() },
  store: { findMany: vi.fn() },
}));

vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/health/checks", () => ({
  checkReadiness: vi.fn().mockResolvedValue({ database: "reachable", redis: { configured: false, connected: false } }),
}));
vi.mock("@/lib/security/integration-registry", () => ({
  getIntegrationRegistry: vi.fn().mockReturnValue([]),
}));
vi.mock("@/lib/payments/providers/paystack/paystack-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payments/providers/paystack/paystack-config")>();
  return {
    ...actual,
    resolvePaystackConfiguration: vi.fn().mockReturnValue({ state: { configured: false, active: false, environment: "not-configured" } }),
  };
});
vi.mock("@/lib/commercial/configuration.service", () => ({
  getActiveParcelProfiles: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/marketplace-checkout/delivery-policy-configuration", () => ({
  listDeliveryMatrices: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/client-platform/driver-cash.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-platform/driver-cash.service")>()),
  readBankInstructions: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/production-readiness/evidence", () => ({
  acceptanceKeys: ["payment_integration_acceptance"],
  listAcceptanceEvidence: vi.fn().mockResolvedValue([]),
  evidenceIsCurrent: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/marketplace-checkout/courier-tariff-policy", () => ({ marketplaceCourierTariffPolicy: vi.fn().mockResolvedValue(null) }));
import { marketplaceCourierTariffPolicy } from "@/lib/marketplace-checkout/courier-tariff-policy";
import { getProductionReadiness } from "@/lib/production-readiness/service";

describe("Commercial Program Readiness Scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(marketplaceCourierTariffPolicy).mockResolvedValue(null);
    db.deliveryServiceDefinition.count.mockResolvedValue(1);
    db.deliveryServiceDefinition.findMany.mockResolvedValue([
      { stableKey: "CLIENT_STANDARD", status: "ACTIVE", effectiveFrom: new Date("2020-01-01T00:00:00.000Z"), effectiveTo: null },
    ]);
    db.deliveryRegion.findMany.mockResolvedValue([
      {
        id: "region-gp-1",
        active: true,
        pricingEnabled: true,
        province: "Gauteng",
        coverageMode: "RADIUS",
        centerLat: -26.2,
        centerLng: 28.04,
        coverageRadiusKm: 40,
        maxDistanceKm: 80,
      },
    ]);
    db.parcelProfile.findMany.mockResolvedValue([]);
    db.commissionPlan.findMany.mockResolvedValue([]);
    db.store.findMany.mockResolvedValue([]);
    db.subscriptionPlanVersion.count.mockResolvedValue(0);
    db.promoterProgramVersion.count.mockResolvedValue(0);
    db.advertisingRateCardVersion.count.mockResolvedValue(0);
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    db.systemSetting.findUnique.mockResolvedValue(null);
    db.operationalProcessorRun.findFirst.mockResolvedValue(null);
    db.notificationEventRoute.findMany.mockResolvedValue([]);
    db.notificationEventRouteVersion.findMany.mockResolvedValue([]);
    db.notificationTemplateVersion.findMany.mockResolvedValue([]);
    db.notificationRecipientPolicyVersion.findMany.mockResolvedValue([]);
    db.productionAcceptanceRecord.findMany.mockResolvedValue([]);
    db.retentionPolicyVersion.findMany.mockResolvedValue([]);
  });

  it("does not label missing evidence as belonging to the deployed release", async () => {
    vi.stubEnv("RAILWAY_GIT_COMMIT_SHA", "a".repeat(40));
    try {
      const entry = (await getProductionReadiness()).liveAcceptanceChecks.find(c => c.key === "payment_integration_acceptance");
      expect(entry).toMatchObject({ status: "BLOCKED_LIVE_ACCEPTANCE", evidence: { evidenceStatus: "MISSING", currentRelease: false } });
    } finally { vi.unstubAllEnvs(); }
  });

  it("reports DISABLED_BY_POLICY when excluded commercial program count is 0", async () => {
    const report = await getProductionReadiness();

    const sub = report.capabilities.find((c) => c.key === "store_subscription_configuration");
    expect(sub).toBeDefined();
    expect(sub?.status).toBe("DISABLED_BY_POLICY");
    expect(sub?.reasonCode).toBe("COMMERCIAL_PROGRAM_INACTIVE_BY_POLICY");

    const prom = report.capabilities.find((c) => c.key === "promoter_commercial_configuration");
    expect(prom).toBeDefined();
    expect(prom?.status).toBe("DISABLED_BY_POLICY");
    expect(prom?.reasonCode).toBe("COMMERCIAL_PROGRAM_INACTIVE_BY_POLICY");

    const adv = report.capabilities.find((c) => c.key === "advertising_package_configuration");
    expect(adv).toBeDefined();
    expect(adv?.status).toBe("DISABLED_BY_POLICY");
    expect(adv?.reasonCode).toBe("COMMERCIAL_PROGRAM_INACTIVE_BY_POLICY");
  });

  it("reports BLOCKED_CONFIGURATION with COMMERCIAL_SCOPE_CONFLICT when an excluded program has active versions", async () => {
    db.subscriptionPlanVersion.count.mockResolvedValue(2);
    db.promoterProgramVersion.count.mockResolvedValue(1);
    db.advertisingRateCardVersion.count.mockResolvedValue(3);

    const report = await getProductionReadiness();

    const sub = report.capabilities.find((c) => c.key === "store_subscription_configuration");
    expect(sub?.status).toBe("BLOCKED_CONFIGURATION");
    expect(sub?.reasonCode).toBe("COMMERCIAL_SCOPE_CONFLICT");

    const prom = report.capabilities.find((c) => c.key === "promoter_commercial_configuration");
    expect(prom?.status).toBe("BLOCKED_CONFIGURATION");
    expect(prom?.reasonCode).toBe("COMMERCIAL_SCOPE_CONFLICT");

    const adv = report.capabilities.find((c) => c.key === "advertising_package_configuration");
    expect(adv?.status).toBe("BLOCKED_CONFIGURATION");
    expect(adv?.reasonCode).toBe("COMMERCIAL_SCOPE_CONFLICT");
  });
});

describe("owner-approved 50/50 personal parcel COD production readiness", () => {
  const date = new Date("2026-10-25T00:00:00.000Z");
  const bank = {
    bankName: "Verified test bank", accountName: "KT Couriers Pty", accountNumber: "123456789",
    branchCode: "123456", referenceHint: "Use delivery reference", expectedVersion: 1, handoverEnabled: false,
  };
  const approval = { approvedByUserId: "finance-reviewer", approvedAt: "2026-10-26T12:00:00.000Z", remittanceApproved: true, remittanceUpdatedAt: date.toISOString(), settlementTiming: "Before midnight SAST on the day of collection" };
  const valid = { id: "personal-cod", mode: "DEPOSIT_PLUS_COD", storeId: null, deliveryServiceId: "CLIENT_STANDARD",
    orderType: "PARCEL_DOCUMENT", provinceScope: ["Gauteng"], regionId: null,
    maximumCodAmount: { toString: () => "1000.00" }, depositPercent: { toString: () => "0.5" }, depositAmount: null,
    createdByUserId: "policy-author", policyEvidence: approval };
  beforeEach(() => {
    db.deliveryServiceDefinition.count.mockResolvedValue(1);
    db.deliveryServiceDefinition.findMany.mockResolvedValue([
      { stableKey: "CLIENT_STANDARD", status: "ACTIVE", effectiveFrom: new Date("2020-01-01T00:00:00.000Z"), effectiveTo: null },
    ]);
    db.deliveryRegion.findMany.mockResolvedValue([
      {
        id: "region-gp-1",
        active: true,
        pricingEnabled: true,
        province: "Gauteng",
        coverageMode: "RADIUS",
        centerLat: -26.2,
        centerLng: 28.04,
        coverageRadiusKm: 40,
        maxDistanceKm: 80,
      },
    ]);
    db.parcelProfile.findMany.mockResolvedValue([]);
    db.commissionPlan.findMany.mockResolvedValue([]);
    db.store.findMany.mockResolvedValue([]);
    db.subscriptionPlanVersion.count.mockResolvedValue(0);
    db.promoterProgramVersion.count.mockResolvedValue(0);
    db.advertisingRateCardVersion.count.mockResolvedValue(0);
    db.systemSetting.findUnique.mockResolvedValue({ value: bank, updatedAt: date });
    db.operationalProcessorRun.findFirst.mockResolvedValue(null);
    db.notificationEventRoute.findMany.mockResolvedValue([]);
    db.notificationEventRouteVersion.findMany.mockResolvedValue([]);
    db.notificationTemplateVersion.findMany.mockResolvedValue([]);
    db.notificationRecipientPolicyVersion.findMany.mockResolvedValue([]);
    db.productionAcceptanceRecord.findMany.mockResolvedValue([]);
  });
  it("recognizes an independently approved 50% digital plus 50% cash policy for personal parcels", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([valid]);
    const entry = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(entry).toMatchObject({ status: "READY", reasonCode: "COD_SCOPED_APPROVAL_CURRENT", evidence: { scopedPolicyCount: 1 } });
  });
  it("does not treat full cash or an unreviewed non-50% personal cash policy as approved", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...valid, mode: "FULL_COD", depositPercent: null }]);
    const fullCash = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(fullCash).toMatchObject({ status: "BLOCKED_EXTERNAL_INPUT", reasonCode: "COD_APPROVED_SCOPE_MISSING" });

    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...valid, depositPercent: { toString: () => "0.6" } }]);
    const nonFiftyFifty = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(nonFiftyFifty).toMatchObject({ status: "BLOCKED_EXTERNAL_INPUT", reasonCode: "COD_APPROVED_SCOPE_MISSING" });
  });
  it("recognizes a later policy only when the exact different share is independently reviewed", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...valid, depositPercent: { toString: () => "0.4" }, policyEvidence: { ...approval, approvedDepositPercent: "0.4" } }]);
    const eligible = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(eligible).toMatchObject({ status: "READY", reasonCode: "COD_SCOPED_APPROVAL_CURRENT" });
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...valid, depositPercent: { toString: () => "0.4" }, policyEvidence: { ...approval, approvedDepositPercent: "0.5" } }]);
    const mismatch = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(mismatch).toMatchObject({ status: "BLOCKED_EXTERNAL_INPUT" });
  });
  it("does not mistake a store-scoped 50/50 business policy for personal parcel COD", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...valid, mode: "DEPOSIT_PLUS_COD", storeId: "store-1", depositPercent: { toString: () => "0.5" } }]);
    const entry = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(entry).toMatchObject({ status: "BLOCKED_EXTERNAL_INPUT", reasonCode: "COD_APPROVED_SCOPE_MISSING" });
  });
  it("does not authorize COD after the banking instructions have changed", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([valid]);
    db.systemSetting.findUnique.mockResolvedValue({ value: bank, updatedAt: new Date("2026-10-25T10:00:00Z") });
    const entry = (await getProductionReadiness()).capabilities.find(c => c.key === "cod_policy");
    expect(entry).toMatchObject({ status: "BLOCKED_EXTERNAL_INPUT" });
  });
});

describe("Marketplace delivery pricing readiness", () => {
  it("accepts the configured courier pricing model without requiring a separate matrix", async () => {
    vi.mocked(marketplaceCourierTariffPolicy).mockResolvedValue({ enabled: true, defaultServiceKey: "CLIENT_ECONOMY", approvalReference: "reviewed-owner-approval" });
    db.deliveryServiceDefinition.findFirst.mockResolvedValue({ id: "active-service" });
    const result = (await getProductionReadiness()).capabilities.find(item => item.key === "marketplace_delivery_fee_matrix");
    expect(result).toMatchObject({ status: "READY", reasonCode: "APPROVED_MARKETPLACE_COURIER_TARIFFS" });
    expect(db.deliveryServiceDefinition.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ stableKey: "CLIENT_ECONOMY", status: "ACTIVE" }) }));
  });
  it("blocks a configured courier pricing model whose service is no longer active", async () => {
    vi.mocked(marketplaceCourierTariffPolicy).mockResolvedValue({ enabled: true, defaultServiceKey: "CLIENT_ECONOMY", approvalReference: "reviewed-owner-approval" });
    db.deliveryServiceDefinition.findFirst.mockResolvedValue(null);
    const result = (await getProductionReadiness()).capabilities.find(item => item.key === "marketplace_delivery_fee_matrix");
    expect(result).toMatchObject({ status: "BLOCKED_CONFIGURATION", reasonCode: "MARKETPLACE_COURIER_SERVICE_UNAVAILABLE" });
  });
});

describe("Commission coverage scoping across active business accounts vs commercially eligible sellers", () => {
  it("queries only commercially eligible non-QA marketplace stores so incomplete parcel business accounts do not trigger false marketplace plan blockers", async () => {
    db.store.findMany.mockResolvedValue([]);
    db.commissionPlan.findMany.mockResolvedValue([
      {
        subjectType: "COURIER_ORDER",
        scopeKey: "GLOBAL:COURIER_ORDER",
        currency: "ZAR",
        status: "ACTIVE",
        basisType: "ORDER_TOTAL",
        effectiveFrom: new Date("2026-11-01T00:00:00Z"),
        effectiveUntil: null,
        calculationVersion: "courier-v1",
        createdByUserId: "maker-1",
        approvedByUserId: "reviewer-1",
        approvedAt: new Date("2026-11-02T00:00:00Z"),
        rules: [
          {
            id: "r1",
            ruleCode: "COURIER_FEE",
            allocationType: "PLATFORM_COMMISSION_REVENUE",
            beneficiaryType: "PLATFORM",
            calculationMethod: "PERCENTAGE_BPS",
            rateBasisPoints: 1000,
            fixedAmount: null,
            minimumAmount: null,
            maximumAmount: null,
            priority: 1,
            isRequired: true,
          },
        ],
      },
    ]);

    const report = await getProductionReadiness();
    expect(report.capabilities.find(c => c.key === "approved_commission_plan")).toMatchObject({
      status: "READY", reasonCode: "APPROVED_COURIER_COMMISSION_PLAN_CURRENT", evidence: { courierPlanCount: 1 },
    });
    expect(report.capabilities.find(c => c.key === "marketplace_commission_plan_coverage")).toMatchObject({
      status: "READY", reasonCode: "MARKETPLACE_COMMISSION_SCOPE_COVERAGE_CURRENT", evidence: { activeStoreCount: 0, missingStorePlanCount: 0 },
    });
    expect(db.store.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "ACTIVE",
          isQaAcceptance: false,
          checkoutCertification: { is: { status: "APPROVED", approvedAt: { not: null, lte: expect.any(Date) }, expiresAt: { gt: expect.any(Date) } } },
          storefrontDocument: { is: { publicStatus: "ACTIVE", publishedOfferCount: { gt: 0 } } },
        }),
      }),
    );
  });

  it("blocks only marketplace commission coverage when a commercially eligible non-QA seller lacks an active STORE subtotal plan", async () => {
    db.store.findMany.mockResolvedValue([{ id: "eligible-seller-1", checkoutCertification: { status: "APPROVED", preparedByUserId: "maker", approvedByUserId: "reviewer", approvedAt: new Date("2026-11-02T00:00:00Z"), expiresAt: new Date("2027-01-01T00:00:00Z") } }]);
    db.commissionPlan.findMany.mockResolvedValue([
      {
        subjectType: "COURIER_ORDER",
        scopeKey: "GLOBAL:COURIER_ORDER",
        currency: "ZAR",
        status: "ACTIVE",
        basisType: "ORDER_TOTAL",
        effectiveFrom: new Date("2026-11-01T00:00:00Z"),
        effectiveUntil: null,
        calculationVersion: "courier-v1",
        createdByUserId: "maker-1",
        approvedByUserId: "reviewer-1",
        approvedAt: new Date("2026-11-02T00:00:00Z"),
        rules: [
          {
            id: "r1",
            ruleCode: "COURIER_FEE",
            allocationType: "PLATFORM_COMMISSION_REVENUE",
            beneficiaryType: "PLATFORM",
            calculationMethod: "PERCENTAGE_BPS",
            rateBasisPoints: 1000,
            fixedAmount: null,
            minimumAmount: null,
            maximumAmount: null,
            priority: 1,
            isRequired: true,
          },
        ],
      },
    ]);

    const report = await getProductionReadiness();
    expect(report.capabilities.find(c => c.key === "approved_commission_plan")).toMatchObject({
      status: "READY", reasonCode: "APPROVED_COURIER_COMMISSION_PLAN_CURRENT", evidence: { courierPlanCount: 1 },
    });
    expect(report.capabilities.find(c => c.key === "marketplace_commission_plan_coverage")).toMatchObject({
      status: "BLOCKED_HUMAN_APPROVAL", severity: "BLOCKER",
      reasonCode: "STORE_COMMISSION_PLAN_COVERAGE_INCOMPLETE",
      evidence: expect.objectContaining({ activeStoreCount: 1, missingStorePlanCount: 1 }),
    });
  });
});
