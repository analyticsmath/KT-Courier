import { digitalCheckoutConfig } from "@/lib/runtime/digital-checkout";
import { beforeEach, describe, it, expect, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { GOVERNED_COMMERCE_CONTROL_KEY, GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY } from "@/lib/governance/commercial-scope";
import { resolveMarketplacePaymentPlan } from "@/lib/marketplace-checkout/payment-plan";
import { INITIAL_HIGH_RISK_AREAS } from "@/lib/settings/high-risk-area-policy";
import type { AuthenticatedUser } from "@/types/domain";
const db = vi.hoisted(() => ({
  businessModule: { findFirst: vi.fn() },
  paymentMethodPolicy: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
  },
  systemSetting: { findUnique: vi.fn(), findMany: vi.fn() },
  store: { findUnique: vi.fn() },
  deliveryServiceDefinition: { findFirst: vi.fn() },
  deliveryRegion: { findFirst: vi.fn(), findMany: vi.fn() },
  order: { findUnique: vi.fn(), update: vi.fn() },
  cashOnDelivery: { delete: vi.fn(), update: vi.fn() },
  adminActivityLog: { create: vi.fn(), findFirst: vi.fn() },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
}));
const permission = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: permission }));
import {
  resolvePaymentBreakdown,
  resolvePaymentPolicy,
} from "@/lib/payments/payment-policy.service";
import {
  PaymentConfigurationSchema,
  savePaymentConfiguration,
  approvePaymentConfiguration,
} from "@/lib/client-platform/payment-configuration.service";
const base = {
  id: "policy",
  versionNumber: 1,
  status: "ACTIVE",
  mode: "DEPOSIT_PLUS_COD",
  storeId: "corder12345678901234567890",
  businessModuleId: null,
  deliveryServiceId: null,
  orderType: null,
  provinceScope: null,
  regionId: null,
  orderId: null,
  depositPercent: new Prisma.Decimal("0.5"),
  depositAmount: null,
  maximumCodAmount: new Prisma.Decimal(100),
  effectiveFrom: new Date("2020-01-01T00:00:00Z"),
  effectiveTo: null,
};
const actor = {
  id: "admin",
  role: "ADMIN",
  status: "ACTIVE",
} as AuthenticatedUser;
const input = {
  storeId: base.storeId,
  deliveryServiceId: "CLIENT_STANDARD",
  provinces: ["Gauteng"] as ["Gauteng"],
  regionId: null,
  orderId: null,
  mode: "DEPOSIT_PLUS_COD" as const,
  depositPercent: "0.5",
  maximumCodAmount: "100",
  active: true,
  expectedVersion: 1,
  reason: "Approved business cash split",
};
beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation((fn: (tx: typeof db) => unknown) =>
    fn(db),
  );
  db.paymentMethodPolicy.findMany.mockResolvedValue([base]);
  db.paymentMethodPolicy.create.mockResolvedValue({ id: "new-policy" });
  db.store.findUnique.mockResolvedValue({
    status: "ACTIVE",
    ownerUser: { status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  permission.mockResolvedValue(true);
  db.deliveryServiceDefinition.findFirst.mockResolvedValue({ stableKey: "CLIENT_STANDARD" });
  db.deliveryRegion.findMany.mockResolvedValue([
    {
      id: "reg-gauteng",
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
});
describe("scoped cash payment policies", () => {
  it.each([
    ["pickup", "risk-origin", "safe-destination", "risk-origin"],
    ["drop-off", "safe-origin", "risk-destination", "risk-destination"],
  ])("blocks parcel cash when the %s region is high risk", async (_label, originRegionId, destinationRegionId, markedRegionId) => {
    db.systemSetting.findUnique.mockResolvedValue({ type: "JSON", value: [markedRegionId] });
    await expect(resolvePaymentBreakdown({
      storeId: base.storeId,
      orderType: "PARCEL_DOCUMENT",
      originRegionId,
      destinationRegionId,
      authoritativeTotal: "100.00",
    })).rejects.toMatchObject({ code: "HIGH_RISK_CASH_RESTRICTED" });
  });
  it("fails closed when high-risk region configuration is malformed", async () => {
    db.systemSetting.findUnique.mockResolvedValue({ type: "JSON", value: "not-an-array" });
    await expect(resolvePaymentBreakdown({
      storeId: base.storeId,
      orderType: "PARCEL_DOCUMENT",
      originRegionId: "origin",
      destinationRegionId: "destination",
      authoritativeTotal: "100.00",
    })).rejects.toMatchObject({ code: "HIGH_RISK_POLICY_UNAVAILABLE" });
  });
  it("only allows store or module deposit drafts to restrict the pay-in-full choice", () => {
    const restricted = { ...input, payInFullWhenCashEligible: false };
    expect(PaymentConfigurationSchema.safeParse(restricted).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({ ...restricted, mode: "DIGITAL", depositPercent: null }).success).toBe(false);
    expect(PaymentConfigurationSchema.safeParse({ ...restricted, storeId: null, orderType: "PARCEL_DOCUMENT" }).success).toBe(false);
    expect(PaymentConfigurationSchema.safeParse({ ...restricted, orderId: base.storeId }).success).toBe(false);
  });
  it("restricts full payment only on the eligible split and preserves legacy evidence", async () => {
    const request = { storeId: base.storeId, authoritativeTotal: "110.00" };
    const original = await resolvePaymentBreakdown(request);
    expect(original.policyEvidence).not.toHaveProperty("payInFullWhenCashEligible");
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, policyEvidence: { payInFullWhenCashEligible: false } }]);
    expect(await resolvePaymentBreakdown(request)).toMatchObject({ mode: "DEPOSIT_PLUS_COD", digitalRequired: "55.00",
      cashRequired: "55.00", policyEvidence: { payInFullWhenCashEligible: false } });
  });
  it.each(["STORE_MARKETPLACE", "PARCEL_DOCUMENT"])("limits the complete %s order independently of cash in hand", async orderType => {
    const updatedAt = new Date();
    const moduleWithLimit = (maximumCodOrderZar: string) => ({ updatedAt, commercialPolicy: {
      maximumCodOrderZar, additionalPerKmZar: null, minimumDeliveryFeeZar: null, maximumDeliveryFeeZar: null, message: "Distance fee",
    } });
    const request = { orderType, storeId: base.storeId, businessModuleId: "module", authoritativeTotal: "150.00" };
    db.businessModule.findFirst.mockResolvedValue(moduleWithLimit("150.00"));
    expect(await resolvePaymentBreakdown(request)).toMatchObject({
      digitalRequired: "75.00", cashRequired: "75.00",
      policyEvidence: { moduleLimit: { businessModuleId: "module", maximumCodOrderZar: "150.00", moduleUpdatedAt: updatedAt.toISOString() } },
    });
    await expect(resolvePaymentBreakdown({ ...request, authoritativeTotal: "150.01" })).rejects.toMatchObject({ code: "COD_LIMIT_EXCEEDED" });
    db.businessModule.findFirst.mockResolvedValue(moduleWithLimit("500.00"));
    await expect(resolvePaymentBreakdown({ ...request, authoritativeTotal: "250.00" })).rejects.toMatchObject({ code: "COD_LIMIT_EXCEEDED" });
    db.businessModule.findFirst.mockResolvedValue(moduleWithLimit("0.00"));
    await expect(resolvePaymentBreakdown(request)).rejects.toMatchObject({ code: "COD_LIMIT_EXCEEDED" });
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, mode: "DIGITAL" }]);
    expect((await resolvePaymentBreakdown(request)).digitalRequired).toEqual("150.00");
  });
  it("keeps digital-only parcel payment available in a high-risk area", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, mode: "DIGITAL" }]);
    const result = await resolvePaymentBreakdown({
      storeId: base.storeId,
      orderType: "PARCEL_DOCUMENT",
      originRegionId: "risk-origin",
      destinationRegionId: "risk-destination",
      authoritativeTotal: "100.00",
    });
    expect(result.mode).toBe("DIGITAL_ONLY");
    expect(db.systemSetting.findUnique).not.toHaveBeenCalled();
  });
  it("rejects reversed effective windows and expired activation", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, deliveryServiceId: input.deliveryServiceId, provinceScope: input.provinces }]);
    expect(PaymentConfigurationSchema.safeParse({ ...input, effectiveFrom: "2030-01-02T00:00:00Z", effectiveTo: "2030-01-01T00:00:00Z" }).success).toBe(false);
    await expect(savePaymentConfiguration(actor, { ...input, effectiveFrom: "2020-01-01T00:00:00Z", effectiveTo: "2020-01-02T00:00:00Z" })).rejects.toMatchObject({ code: "PAYMENT_POLICY_PERIOD_INVALID" });
    expect(db.paymentMethodPolicy.create).not.toHaveBeenCalled();
  });
  it("schedules a digital successor without superseding current authority early", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, deliveryServiceId: input.deliveryServiceId, provinceScope: input.provinces }]);
    await savePaymentConfiguration(actor, { ...input, mode: "DIGITAL", depositPercent: null, maximumCodAmount: null, effectiveFrom: "2030-01-01T00:00:00Z", effectiveTo: "2030-02-01T00:00:00Z" });
    expect(db.paymentMethodPolicy.updateMany).toHaveBeenCalledWith({ where: { id: base.id, status: "ACTIVE" }, data: { effectiveTo: new Date("2030-01-01T00:00:00Z") } });
    expect(db.paymentMethodPolicy.create.mock.calls[0][0].data).toMatchObject({ status: "ACTIVE", effectiveFrom: new Date("2030-01-01T00:00:00Z"), effectiveTo: new Date("2030-02-01T00:00:00Z") });
  });
  it("cancels a future authority without writing an end before its start", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, deliveryServiceId: input.deliveryServiceId, provinceScope: input.provinces, effectiveFrom: new Date("2030-01-01T00:00:00Z") }]);
    await savePaymentConfiguration(actor, { ...input, active: false });
    expect(db.paymentMethodPolicy.updateMany).toHaveBeenCalledWith({ where: { id: base.id, status: "ACTIVE" }, data: { status: "SUPERSEDED" } });
  });
  it("requires explicit cancellation before an overlapping scheduled replacement", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, deliveryServiceId: input.deliveryServiceId, provinceScope: input.provinces, effectiveFrom: new Date("2030-02-01T00:00:00Z") }]);
    await expect(savePaymentConfiguration(actor, { ...input, mode: "DIGITAL", depositPercent: null, effectiveFrom: "2030-01-01T00:00:00Z" })).rejects.toMatchObject({ code: "PAYMENT_POLICY_SCHEDULE_CONFLICT" });
    expect(db.paymentMethodPolicy.create).not.toHaveBeenCalled();
  });
  it("matches every province, service and destination scope", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([
      {
        ...base,
        provinceScope: ["Gauteng"],
        deliveryServiceId: "CLIENT_STANDARD",
        regionId: "jhb",
      },
    ]);
    expect(
      (
        await resolvePaymentBreakdown({
          storeId: base.storeId,
          provinces: ["Gauteng", "Gauteng"],
          deliveryServiceKey: "CLIENT_STANDARD",
          regionId: "jhb",
          authoritativeTotal: "179.00",
        })
      ).digitalRequired,
    ).toBe("89.50");
    await expect(
      resolvePaymentBreakdown({
        storeId: base.storeId,
        provinces: ["Gauteng", "Western Cape"],
        deliveryServiceKey: "CLIENT_STANDARD",
        regionId: "jhb",
        authoritativeTotal: "179.00",
      }),
    ).rejects.toMatchObject({ code: "PAYMENT_POLICY_NOT_CONFIGURED" });
  });
  it("requires province evidence when the policy has a province scope", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([
      { ...base, provinceScope: ["Gauteng"] },
    ]);
    await expect(
      resolvePaymentPolicy({ storeId: base.storeId }),
    ).rejects.toMatchObject({ code: "PAYMENT_POLICY_NOT_CONFIGURED" });
  });
  it("applies the maximum to required cash, not the full total", async () => {
    expect(
      (
        await resolvePaymentBreakdown({
          storeId: base.storeId,
          authoritativeTotal: "200.00",
        })
      ).cashRequired,
    ).toBe("100.00");
    await expect(
      resolvePaymentBreakdown({
        storeId: base.storeId,
        authoritativeTotal: "200.02",
      }),
    ).rejects.toMatchObject({ code: "COD_LIMIT_EXCEEDED" });
  });
  it("denies global cash eligibility", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([
      { ...base, storeId: null },
    ]);
    await expect(
      resolvePaymentBreakdown({
        storeId: base.storeId,
        authoritativeTotal: "100.00",
      }),
    ).rejects.toMatchObject({ code: "COD_BUSINESS_NOT_APPROVED" });
  });
  it("denies suspended businesses", async () => {
    db.store.findUnique.mockResolvedValue({
      status: "SUSPENDED",
      ownerUser: { status: "ACTIVE", emailVerifiedAt: new Date() },
    });
    await expect(
      resolvePaymentBreakdown({
        storeId: base.storeId,
        authoritativeTotal: "100.00",
      }),
    ).rejects.toMatchObject({ code: "COD_BUSINESS_NOT_APPROVED" });
  });
  it("rejects equally specific overlapping scopes", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([
      { ...base, provinceScope: ["Gauteng"] },
      { ...base, id: "other", provinceScope: ["Gauteng", "Limpopo"] },
    ]);
    await expect(
      resolvePaymentPolicy({ storeId: base.storeId, provinces: ["Gauteng"] }),
    ).rejects.toMatchObject({ code: "PAYMENT_POLICY_CONFLICT" });
  });
  it("selects the newest version of the same scope", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([
      base,
      { ...base, id: "new", versionNumber: 2 },
    ]);
    expect((await resolvePaymentPolicy({ storeId: base.storeId })).id).toBe(
      "new",
    );
  });
  it("resolves canonical and historical marketplace scopes as one versioned authority", async () => {
    const historical = { ...base, id: "historical", orderType: "STORE" };
    const canonical = { ...base, id: "canonical", orderType: "STORE_MARKETPLACE", versionNumber: 2 };
    db.paymentMethodPolicy.findMany.mockResolvedValue([base, historical, canonical]);
    for (const orderType of ["STORE", "STORE_MARKETPLACE"]) {
      expect((await resolvePaymentPolicy({ storeId: base.storeId, orderType })).id).toBe("canonical");
    }
    expect((await resolvePaymentPolicy({ storeId: base.storeId, orderType: "PARCEL_DOCUMENT" })).id).toBe(base.id);
    db.paymentMethodPolicy.findMany.mockResolvedValue([historical, { ...canonical, versionNumber: 1 }]);
    await expect(resolvePaymentPolicy({ storeId: base.storeId, orderType: "STORE_MARKETPLACE" }))
      .rejects.toMatchObject({ code: "PAYMENT_POLICY_CONFLICT" });
  });
  it("restricts matrix deposits to single-store marketplace policies with active approved pricing", async () => {
    const matrix = { ...input, orderType: "STORE_MARKETPLACE" as const, deliveryServiceId: "MARKETPLACE_MATRIX", expectedVersion: 0 };
    for (const orderType of ["PARCEL_DOCUMENT", null]) {
      expect(PaymentConfigurationSchema.safeParse({ ...matrix, orderType }).success).toBe(false);
    }
    expect(PaymentConfigurationSchema.safeParse({ ...matrix, storeId: null }).success).toBe(false);
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    db.systemSetting.findMany.mockResolvedValueOnce([]);
    await expect(savePaymentConfiguration(actor, matrix)).rejects.toMatchObject({ code: "PAYMENT_SERVICE_UNAVAILABLE" });
    const start = "2025-01-01T00:00:00.000Z";
    const value = {
      version: 5, status: "ACTIVE", createdByUserId: "maker", approvedByUserId: "reviewer", approvedAt: start,
      effectiveFrom: start, effectiveTo: null, rules: [{ key: "LOCAL", sizeClass: "ANY", minDistanceKm: 0, maxDistanceKm: 30,
        province: "Gauteng", regionId: null, storeId: null, fee: "90.00", highRiskSurcharge: "0.00", minimumFee: "90.00", maximumFee: null }],
    };
    db.systemSetting.findMany.mockResolvedValueOnce([{ value: { ...value, approvedByUserId: "maker" }, updatedAt: new Date() }]);
    await expect(savePaymentConfiguration(actor, matrix)).rejects.toMatchObject({ code: "PAYMENT_SERVICE_UNAVAILABLE" });
    db.systemSetting.findMany.mockResolvedValueOnce([{ value, updatedAt: new Date() }]);
    await savePaymentConfiguration(actor, matrix);
    expect(db.paymentMethodPolicy.create.mock.calls[0][0].data).toMatchObject({
      orderType: "STORE_MARKETPLACE", deliveryServiceId: "MARKETPLACE_MATRIX", storeId: base.storeId, status: "INACTIVE",
    });
    expect(db.deliveryServiceDefinition.findFirst).not.toHaveBeenCalled();
  });
  it("allows marketplace checkout scope without allowing personal or per-order marketplace cash policies", () => {
    const marketplace = { ...input, orderType: "STORE_MARKETPLACE" };
    expect(PaymentConfigurationSchema.safeParse(marketplace).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({ ...marketplace, depositPercent: "0.500" }).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({ ...marketplace, depositPercent: "0.3" }).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({ ...marketplace, depositPercent: "invalid" }).success).toBe(false);
    expect(PaymentConfigurationSchema.safeParse({ ...marketplace, storeId: null }).success).toBe(false);
    expect(PaymentConfigurationSchema.safeParse({ ...marketplace, orderId: "corder22345678901234567890" }).success).toBe(false);
    expect(PaymentConfigurationSchema.safeParse({ ...marketplace, storeId: null, mode: "DIGITAL", depositPercent: null }).success).toBe(true);
  });
  it("saves and independently approves marketplace scope without broadening it to parcels", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    await savePaymentConfiguration(actor, { ...input, orderType: "STORE_MARKETPLACE", expectedVersion: 0 });
    expect(db.paymentMethodPolicy.create.mock.calls[0][0].data).toMatchObject({
      orderType: "STORE_MARKETPLACE", status: "INACTIVE",
    });

    const draft = { ...base, id: "cm00000000000000000000001", status: "INACTIVE",
      createdByUserId: "different-author", orderType: "STORE", deliveryServiceId: "CLIENT_STANDARD",
      provinceScope: ["Gauteng"], depositPercent: new Prisma.Decimal("0.5") };
    db.paymentMethodPolicy.findUnique.mockResolvedValue(draft);
    db.paymentMethodPolicy.findMany.mockResolvedValue([draft]);
    db.systemSetting.findUnique.mockResolvedValue({
      value: { bankName: "Test bank", accountName: "KT Couriers", accountNumber: "1234567890", branchCode: "123456", referenceHint: "Use order reference", expectedVersion: 1 },
      updatedAt: new Date("2026-10-15T10:00:00.000Z"),
    });
    db.adminActivityLog.findFirst.mockResolvedValue({ actorUserId: "bank-author" });
    await approvePaymentConfiguration(actor, {
      policyId: draft.id, expectedVersion: 1, remittanceVerified: true,
      settlementTiming: "Before midnight SAST on the day of collection", reason: "Verify marketplace cash operations",
    });
    expect(db.paymentMethodPolicy.create.mock.calls[1][0].data).toMatchObject({
      orderType: "STORE_MARKETPLACE", status: "ACTIVE", versionNumber: 2,
    });
  });
  it("gives order overrides priority", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([
      {
        ...base,
        provinceScope: ["Gauteng"],
        regionId: "jhb",
        deliveryServiceId: "CLIENT_STANDARD",
      },
      { ...base, id: "override", orderId: "order" },
    ]);
    expect(
      (
        await resolvePaymentPolicy({
          storeId: base.storeId,
          orderId: "order",
          provinces: ["Gauteng"],
          regionId: "jhb",
          deliveryServiceKey: "CLIENT_STANDARD",
        })
      ).id,
    ).toBe("override");
  });
  it("requires a business and cash maximum for admin configuration", () => {
    expect(
      PaymentConfigurationSchema.safeParse({ ...input, storeId: null }).success,
    ).toBe(false);
  });
  it("rejects a stale edit before writing", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, deliveryServiceId: input.deliveryServiceId, provinceScope: input.provinces }]);
    await expect(
      savePaymentConfiguration(actor, { ...input, expectedVersion: 0 }),
    ).rejects.toMatchObject({ status: 409 });
    expect(db.paymentMethodPolicy.create).not.toHaveBeenCalled();
  });
  it("audits the actual administrator and creates the successor version", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...base, deliveryServiceId: input.deliveryServiceId, provinceScope: input.provinces }]);
    await savePaymentConfiguration(actor, input);
    expect(db.paymentMethodPolicy.create.mock.calls[0][0].data).toMatchObject({
      versionNumber: 2,
      createdByUserId: "admin",
      status: "INACTIVE",
    });
    expect(db.adminActivityLog.create.mock.calls[0][0].data.actorUserId).toBe(
      "admin",
    );
    expect(db.paymentMethodPolicy.updateMany).not.toHaveBeenCalled();
  });
  it("blocks per-order digital changes once payment is prepared", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    db.order.findUnique.mockResolvedValue({
      storeId: base.storeId,
      status: "CONFIRMED",
      payments: [{ id: "prepared" }],
      pricingQuote: { total: new Prisma.Decimal(100) },
      priceEstimate: new Prisma.Decimal(100),
    });
    await expect(
      savePaymentConfiguration(actor, {
        ...input,
        mode: "DIGITAL",
        depositPercent: null,
        expectedVersion: 0,
        orderId: "corder22345678901234567890",
      }),
    ).rejects.toMatchObject({ code: "PAYMENT_ORDER_LOCKED" });
    expect(db.order.update).not.toHaveBeenCalled();
  });
  it("cannot override a marketplace courier bridge even without a direct parcel payment", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    db.order.findUnique.mockResolvedValue({
      storeId: base.storeId, status: "PENDING", payments: [],
      marketplaceStoreOrderBridge: { id: "committed-marketplace-order" },
      pricingQuote: { total: new Prisma.Decimal(100) },
      priceEstimate: new Prisma.Decimal(100),
    });
    await expect(savePaymentConfiguration(actor, {
      ...input, mode: "DIGITAL", depositPercent: null, expectedVersion: 0,
      orderId: "corder22345678901234567890",
    })).rejects.toMatchObject({ code: "PAYMENT_ORDER_LOCKED" });
    expect(db.order.update).not.toHaveBeenCalled();
  });
  it("denies unauthorized admins before reading the policy", async () => {
    permission.mockResolvedValue(false);
    await expect(savePaymentConfiguration(actor, input)).rejects.toMatchObject({
      status: 403,
    });
    expect(db.paymentMethodPolicy.findMany).not.toHaveBeenCalled();
  });
  it("rejects new FULL_COD policies and accepts an explicitly scoped 50/50 deposit parcel policy for individual customers", () => {
    expect(PaymentConfigurationSchema.safeParse({
      ...input, storeId: null, mode: "FULL_COD", depositPercent: null,
    }).success).toBe(false);
    expect(PaymentConfigurationSchema.safeParse({
      ...input, storeId: null, mode: "DEPOSIT_PLUS_COD", orderType: "PARCEL_DOCUMENT", depositPercent: "0.5",
    }).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({
      ...input, storeId: null, mode: "DEPOSIT_PLUS_COD", deliveryServiceId: null, orderType: "PARCEL_DOCUMENT", depositPercent: "0.5",
    }).success).toBe(false);
  });

  it("creates a review-required parcel-only 50/50 deposit+COD policy without auto-approving it", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    await savePaymentConfiguration(actor, {
      ...input, storeId: null, mode: "DEPOSIT_PLUS_COD", orderType: "PARCEL_DOCUMENT", depositPercent: "0.5",
      maximumCodAmount: "300.00", expectedVersion: 0,
      reason: "Offer 50/50 deposit+COD for eligible parcel customers",
    });
    expect(db.paymentMethodPolicy.create.mock.calls[0][0].data).toMatchObject({
      storeId: null, orderType: "PARCEL_DOCUMENT", mode: "DEPOSIT_PLUS_COD", status: "INACTIVE",
    });
    expect(db.store.findUnique).not.toHaveBeenCalled();
  });

  it("rejects retired FULL_COD breakdown and calculates 50/50 DEPOSIT_PLUS_COD cleanly", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([{
      ...base, storeId: null, orderType: "PARCEL_DOCUMENT", mode: "FULL_COD",
      deliveryServiceId: "CLIENT_STANDARD", provinceScope: ["Gauteng"],
      depositPercent: null, maximumCodAmount: new Prisma.Decimal("300.00"),
    }]);
    await expect(resolvePaymentBreakdown({
      orderType: "PARCEL_DOCUMENT", deliveryServiceKey: "CLIENT_STANDARD",
      provinces: ["Gauteng"], authoritativeTotal: "249.00",
    })).rejects.toMatchObject({ code: "PAYMENT_METHOD_NOT_ALLOWED" });
    await expect(resolvePaymentBreakdown({
      orderType: "GROCERY", deliveryServiceKey: "CLIENT_STANDARD",
      provinces: ["Gauteng"], authoritativeTotal: "249.00",
    })).rejects.toMatchObject({ code: "PAYMENT_POLICY_NOT_CONFIGURED" });
  });

  // Production cash requests must include independently mapped localities and
  // the complete high-risk policy; missing geographic evidence fails closed.
  const safeLocalities = {
    originLocality: { city: "Johannesburg", suburb: "Rosebank", province: "Gauteng" },
    destinationLocality: { city: "Johannesburg", suburb: "Bryanston", province: "Gauteng" },
  };
  const areaSettings = (key: string) => key === "delivery.high_risk_region_ids"
    ? { type: "JSON", value: [] }
    : key === "delivery.high_risk_areas"
      ? { type: "JSON", value: INITIAL_HIGH_RISK_AREAS }
      : null;

  it("requires documented independent approval before production 50/50 deposit+cash checkout", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KT_RUNTIME_ENV", "production");
    try {
      db.systemSetting.findUnique.mockImplementation(async (input: { where: { key: string } }) => areaSettings(input.where.key));
      db.paymentMethodPolicy.findMany.mockResolvedValue([{
        ...base, createdByUserId: "author", storeId: null,
        orderType: "PARCEL_DOCUMENT", mode: "DEPOSIT_PLUS_COD",
        deliveryServiceId: "CLIENT_STANDARD", provinceScope: ["Gauteng"],
        depositPercent: new Prisma.Decimal("0.5"), maximumCodAmount: new Prisma.Decimal("300.00"),
        policyEvidence: {},
      }]);
      await expect(resolvePaymentBreakdown({
        orderType: "PARCEL_DOCUMENT", deliveryServiceKey: "CLIENT_STANDARD",
        provinces: ["Gauteng"], authoritativeTotal: "179.00", ...safeLocalities,
      })).rejects.toMatchObject({ code: "COD_PRODUCTION_APPROVAL_REQUIRED" });
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps full digital checkout available when a cash-only split policy cannot be offered", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KT_RUNTIME_ENV", "production");
    try {
      const date = new Date("2026-10-15T10:00:00.000Z");
      db.paymentMethodPolicy.findMany.mockResolvedValue([{
        ...base, deliveryServiceId: "CLIENT_STANDARD", provinceScope: ["Gauteng"], createdByUserId: "maker", policyEvidence: {
          payInFullWhenCashEligible: false, approvedByUserId: "reviewer", approvedAt: date.toISOString(),
          remittanceApproved: true, remittanceUpdatedAt: date.toISOString(), settlementTiming: "Before midnight SAST on the day of collection",
        },
      }]);
      db.systemSetting.findUnique.mockImplementation(async ({ where: { key } }) => {
        if (key === GOVERNED_COMMERCE_CONTROL_KEY) return { value: {
          version: 1, state: "ACTIVE", reason: "Live checkout", updatedByUserId: "owner", updatedAt: date.toISOString(),
          digitalCheckout: { scopeVersion: 0, config: "a".repeat(64), enabledAt: date.toISOString(), enabledBy: "owner" },
        } };
        if (key === GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY) return null;
        if (key === "client_cash_deposit_bank") return { value: {
          bankName: "Test bank", accountName: "KT Couriers", accountNumber: "1234567890", branchCode: "123456",
          referenceHint: "Use order reference", expectedVersion: 1,
        }, updatedAt: date };
        return areaSettings(key);
      });
      const args = { storeId: base.storeId, deliveryServiceKey: "CLIENT_STANDARD", provinces: ["Gauteng"], ...safeLocalities, authoritativeTotal: "100.00" };
      await expect(resolvePaymentBreakdown({ ...args, newCustomerCheckout: true })).rejects.toMatchObject({ code: "COD_PRODUCTION_APPROVAL_REQUIRED" });
      expect(await resolveMarketplacePaymentPlan({ ...args, total: "100.00", fulfilmentMode: "COURIER_DELIVERY", groupCount: 1 }, db as never))
        .toMatchObject({ mode: "DIGITAL_ONLY", cashRequired: "0.00", digitalRequired: "100.00" });
      expect(await resolvePaymentBreakdown(args)).toMatchObject({ mode: "DEPOSIT_PLUS_COD", cashRequired: "50.00" });
    } finally { vi.unstubAllEnvs(); }
  });

  it("permits production 50/50 deposit+COD only with approved cash remittance instructions", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KT_RUNTIME_ENV", "production");
    try {
      const date = new Date("2026-10-15T10:00:00.000Z");
      db.systemSetting.findUnique.mockImplementation(async (input: { where: { key: string } }) => areaSettings(input.where.key));
      db.paymentMethodPolicy.findMany.mockResolvedValue([{
        ...base, createdByUserId: "author", storeId: null,
        orderType: "PARCEL_DOCUMENT", mode: "DEPOSIT_PLUS_COD",
        deliveryServiceId: "CLIENT_STANDARD", provinceScope: ["Gauteng"],
        depositPercent: new Prisma.Decimal("0.5"), maximumCodAmount: new Prisma.Decimal("300.00"),
        policyEvidence: { approvedByUserId: "reviewer", approvedAt: date.toISOString(),
          remittanceApproved: true, remittanceUpdatedAt: date.toISOString(), settlementTiming: "Before midnight SAST on the day of collection" },
      }]);
      const args = { orderType: "PARCEL_DOCUMENT", deliveryServiceKey: "CLIENT_STANDARD",
        provinces: ["Gauteng"], authoritativeTotal: "179.00", ...safeLocalities };
      await expect(resolvePaymentBreakdown(args)).rejects.toMatchObject({ code: "COD_REMITTANCE_NOT_CONFIGURED" });
      db.systemSetting.findUnique.mockImplementation(async (args: { where: { key: string } }) =>
        args.where.key === "client_cash_deposit_bank" ? {
          value: { bankName: "Test bank", accountName: "KT Couriers", accountNumber: "1234567890", branchCode: "123456", referenceHint: "Use order reference", expectedVersion: 1 },
          updatedAt: date,
        } : areaSettings(args.where.key),
      );
      expect(await resolvePaymentBreakdown(args)).toMatchObject({
        mode: "DEPOSIT_PLUS_COD", digitalRequired: "89.50", cashRequired: "89.50",
      });
      vi.stubEnv("KT_DATABASE_CLASSIFICATION", "production");
      vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "CORE_PLATFORM");
      vi.stubEnv("KT_COMMERCE_ENABLED", "true");
      vi.stubEnv("PAYSTACK_MODE", "live");
      vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_live_synthetic_policy_test");
      const policies = ["policy:1"];
      const digitalCheckout = {
        config: digitalCheckoutConfig(process.env), scopeVersion: 0, enabledAt: date.toISOString(), enabledBy: "owner",
        personalCod: { policies, enabledAt: date.toISOString(), enabledBy: "owner" },
      };
      const lookup = db.systemSetting.findUnique.getMockImplementation()!;
      db.systemSetting.findUnique.mockImplementation(async input => input.where.key === GOVERNED_COMMERCE_CONTROL_KEY ?
        { value: { version: 2, state: "ACTIVE", paused: false, reason: "Owner enabled cash", updatedByUserId: "owner", updatedAt: date.toISOString(), digitalCheckout } } : lookup(input));
      const fresh = { ...args, newCustomerCheckout: true };
      expect(await resolvePaymentBreakdown(fresh)).toMatchObject({ digitalRequired: "89.50", cashRequired: "89.50" });
      await expect(resolvePaymentBreakdown({ ...fresh, destinationLocality: { ...fresh.destinationLocality, suburb: "Hillbrow" } }))
        .rejects.toMatchObject({ code: "HIGH_RISK_CASH_RESTRICTED" });
      policies[0] = "policy:2";
      await expect(resolvePaymentBreakdown(fresh)).rejects.toMatchObject({ code: "COD_PRODUCTION_APPROVAL_REQUIRED" });
    } finally { vi.unstubAllEnvs(); }
  });

  it("refuses activating retired FULL_COD drafts while activating reviewed 50/50 DEPOSIT_PLUS_COD drafts", async () => {
    const legacyDraft = { ...base, id: "cm00000000000000000000000", status: "INACTIVE",
      createdByUserId: "different-author", storeId: null, mode: "FULL_COD",
      orderType: "PARCEL_DOCUMENT", deliveryServiceId: "CLIENT_STANDARD",
      provinceScope: ["Gauteng"], depositPercent: null,
      maximumCodAmount: new Prisma.Decimal("300.00") };
    db.paymentMethodPolicy.findUnique.mockResolvedValueOnce(legacyDraft);
    await expect(approvePaymentConfiguration(actor, {
      policyId: legacyDraft.id, expectedVersion: 1, remittanceVerified: true,
      settlementTiming: "Before midnight SAST on the day of collection", reason: "Attempt to approve legacy FULL_COD",
    })).rejects.toMatchObject({ code: "PAYMENT_POLICY_DISCONTINUED", status: 422 });

    const draft = { ...base, id: "cm00000000000000000000001", status: "INACTIVE",
      createdByUserId: "different-author", storeId: null, mode: "DEPOSIT_PLUS_COD",
      orderType: "PARCEL_DOCUMENT", deliveryServiceId: "CLIENT_STANDARD",
      provinceScope: ["Gauteng"], depositPercent: new Prisma.Decimal("0.5"),
      maximumCodAmount: new Prisma.Decimal("300.00") };
    db.paymentMethodPolicy.findUnique.mockResolvedValue(draft);
    db.paymentMethodPolicy.findMany.mockResolvedValue([draft]);
    db.systemSetting.findUnique.mockImplementation(async (args: { where: { key: string } }) =>
      args.where.key === "client_cash_deposit_bank" ? {
        value: { bankName: "Test bank", accountName: "KT Couriers", accountNumber: "1234567890", branchCode: "123456", referenceHint: "Use order reference", expectedVersion: 1 },
        updatedAt: new Date("2026-10-15T10:00:00.000Z"),
      } : null,
    );
    db.adminActivityLog.findFirst.mockResolvedValue({ actorUserId: "bank-author" });
    await expect(approvePaymentConfiguration(actor, {
      policyId: draft.id, expectedVersion: 1, remittanceVerified: true,
      settlementTiming: "Within 24 hours", reason: "Review conflicting remittance deadline",
    })).rejects.toMatchObject({ code: "COD_SETTLEMENT_TIMING_MISMATCH" });
    expect(db.paymentMethodPolicy.create).not.toHaveBeenCalled();
    await approvePaymentConfiguration(actor, {
      policyId: draft.id, expectedVersion: 1, remittanceVerified: true,
      settlementTiming: "Before midnight SAST on the day of collection", reason: "Verified 50/50 deposit + cash operations",
    });
    expect(db.paymentMethodPolicy.create.mock.calls[0][0].data).toMatchObject({
      mode: "DEPOSIT_PLUS_COD", orderType: "PARCEL_DOCUMENT", status: "ACTIVE",
      storeId: null, createdByUserId: "different-author",
      policyEvidence: { approvedByUserId: "admin", remittanceApproved: true },
    });
    const later = { ...draft, depositPercent: new Prisma.Decimal("0.4") };
    db.paymentMethodPolicy.findUnique.mockResolvedValue(later);
    db.paymentMethodPolicy.findMany.mockResolvedValue([later]);
    const review = { policyId: later.id, expectedVersion: 1, remittanceVerified: true as const, settlementTiming: "Before midnight SAST on the day of collection", reason: "Independently approve prospective deposit share" };
    await expect(approvePaymentConfiguration(actor, review)).rejects.toMatchObject({ code: "COD_DEPOSIT_REVIEW_REQUIRED" });
    await expect(approvePaymentConfiguration(actor, { ...review, approvedDepositPercent: "0.5" })).rejects.toMatchObject({ code: "COD_DEPOSIT_REVIEW_REQUIRED" });
    await expect(approvePaymentConfiguration(actor, { ...review, approvedDepositPercent: "0.4", approvedPayInFull: false })).rejects.toMatchObject({ code: "COD_METHOD_REVIEW_REQUIRED" });
    await approvePaymentConfiguration(actor, { ...review, approvedDepositPercent: "0.4" });
    expect(db.paymentMethodPolicy.create.mock.calls.at(-1)?.[0].data).toMatchObject({
      status: "ACTIVE", depositPercent: new Prisma.Decimal("0.4"),
      policyEvidence: { approvedByUserId: "admin", approvedDepositPercent: "0.4" },
    });
  });

  it("supports scoped 50/50 personal-parcel DEPOSIT_PLUS_COD while allowing reviewed prospective share drafts and rejecting unscoped drafts", async () => {
    expect(PaymentConfigurationSchema.safeParse({
      ...input, storeId: null, mode: "DEPOSIT_PLUS_COD", orderType: "PARCEL_DOCUMENT", depositPercent: "0.5",
    }).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({
      ...input, storeId: null, mode: "DEPOSIT_PLUS_COD", orderType: "PARCEL_DOCUMENT", depositPercent: "0.3",
    }).success).toBe(true);
    expect(PaymentConfigurationSchema.safeParse({
      ...input, storeId: null, mode: "DEPOSIT_PLUS_COD", orderType: "PARCEL_DOCUMENT", deliveryServiceId: null,
    }).success).toBe(false);

    vi.stubEnv("NODE_ENV", "production");
    try {
      const date = new Date("2026-10-15T10:00:00.000Z");
      db.paymentMethodPolicy.findMany.mockResolvedValue([{
        ...base, storeId: null, orderType: "PARCEL_DOCUMENT", mode: "DEPOSIT_PLUS_COD",
        deliveryServiceId: "CLIENT_STANDARD", provinceScope: ["Gauteng"],
        depositPercent: new Prisma.Decimal("0.5"), maximumCodAmount: new Prisma.Decimal("1000.00"),
        policyEvidence: { approvedByUserId: "reviewer", approvedAt: date.toISOString(),
          remittanceApproved: true, remittanceUpdatedAt: date.toISOString(), settlementTiming: "Before midnight SAST on the day of collection" },
      }]);
      db.systemSetting.findUnique.mockImplementation(async (args: { where: { key: string } }) =>
        args.where.key === "client_cash_deposit_bank" ? {
          value: { bankName: "Test bank", accountName: "KT Couriers", accountNumber: "1234567890", branchCode: "123456", referenceHint: "Use order reference", expectedVersion: 1 },
          updatedAt: date,
        } : areaSettings(args.where.key),
      );
      expect(await resolvePaymentBreakdown({
        orderType: "PARCEL_DOCUMENT", deliveryServiceKey: "CLIENT_STANDARD",
        provinces: ["Gauteng"], authoritativeTotal: "400.00", ...safeLocalities,
      })).toMatchObject({
        mode: "DEPOSIT_PLUS_COD", digitalRequired: "200.00", cashRequired: "200.00", cashOutstanding: "200.00",
      });
      const later = { ...base, storeId: null, orderType: "PARCEL_DOCUMENT", mode: "DEPOSIT_PLUS_COD", deliveryServiceId: "CLIENT_STANDARD", provinceScope: ["Gauteng"], depositPercent: new Prisma.Decimal("0.4"), maximumCodAmount: new Prisma.Decimal("1000.00"), policyEvidence: { approvedByUserId: "reviewer", approvedAt: date.toISOString(), remittanceApproved: true, remittanceUpdatedAt: date.toISOString(), settlementTiming: "Before midnight SAST on the day of collection" } };
      db.paymentMethodPolicy.findMany.mockResolvedValue([later]);
      const args = { orderType: "PARCEL_DOCUMENT", deliveryServiceKey: "CLIENT_STANDARD", provinces: ["Gauteng"], authoritativeTotal: "249.01", ...safeLocalities };
      await expect(resolvePaymentBreakdown(args)).rejects.toMatchObject({ code: "COD_PRODUCTION_APPROVAL_REQUIRED" });
      db.paymentMethodPolicy.findMany.mockResolvedValue([{ ...later, policyEvidence: { ...later.policyEvidence, approvedDepositPercent: "0.4" } }]);
      expect(await resolvePaymentBreakdown(args)).toMatchObject({ mode: "DEPOSIT_PLUS_COD", digitalRequired: "99.60", cashRequired: "149.41", policyEvidence: { depositPercent: "0.4" } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses COD configuration when scoped region or province lacks an active pricing-enabled region with valid boundaries", async () => {
    db.paymentMethodPolicy.findMany.mockResolvedValue([]);
    db.deliveryRegion.findMany.mockResolvedValue([
      {
        id: "reg-gp-disabled",
        active: true,
        pricingEnabled: false,
        province: "Gauteng",
        coverageMode: "RADIUS",
        centerLat: -26.2,
        centerLng: 28.04,
        coverageRadiusKm: 40,
        maxDistanceKm: 80,
      },
    ]);
    await expect(
      savePaymentConfiguration(actor, {
        ...input,
        storeId: null,
        mode: "DEPOSIT_PLUS_COD",
        orderType: "PARCEL_DOCUMENT",
        depositPercent: "0.5",
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "PAYMENT_REGION_UNAVAILABLE", status: 422 });

    db.deliveryRegion.findFirst.mockResolvedValue({
      id: "cm00000000000000000000099",
      active: true,
      pricingEnabled: true,
      province: "Western Cape",
      coverageMode: "RADIUS",
      centerLat: null,
      centerLng: null,
      coverageRadiusKm: null,
      maxDistanceKm: null,
    });
    await expect(
      savePaymentConfiguration(actor, {
        ...input,
        storeId: null,
        regionId: "cm00000000000000000000099",
        mode: "DEPOSIT_PLUS_COD",
        depositPercent: "0.5",
        orderType: "PARCEL_DOCUMENT",
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "PAYMENT_REGION_UNAVAILABLE", status: 422 });
  });

});
