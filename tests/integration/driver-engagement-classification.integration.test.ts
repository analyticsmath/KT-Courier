import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { OrderStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { installSystemPermissionDefaults } from "@/lib/auth/permission-bootstrap";
import { DriverEngagementSchema, DriverEngagementConflict, setDriverEngagement } from "@/lib/services/driver-engagement.service";
import {
  diagnoseDriverSettlementReadiness,
  produceDriverSettlement,
  SALARIED_DRIVER_EXCLUDED_CODE,
} from "@/lib/services/driver-settlement-producer.service";
import { activateCommissionPlan, approveCommissionPlan, createCommissionPlan, submitCommissionPlan } from "@/lib/services/commission-plan.service";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { createDriver, createPersistedQuote, createRegion, createUser, seedVerifiedPaidOrderEvidence } from "./phase7-5-fixtures";

describe("audited driver freelance / salaried agreement authority", () => {
  const ids = { driver: "", user: "", admin: "" };
  afterAll(async () => {
    if (!ids.driver) return;
    await prisma.adminActivityLog.deleteMany({ where: { entityType: "Driver", entityId: ids.driver } });
    await prisma.driverProfile.delete({ where: { id: ids.driver } });
    await prisma.user.deleteMany({ where: { id: { in: [ids.user, ids.admin] } } });
    await prisma.$disconnect();
  });
  it("records a referenced contract with South African effective date; never changes cash or earnings", async () => {
    const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/absent");
    if (process.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS !== "1"
      || process.env.KT_NETWORK_DISABLED !== "true"
      || url.pathname !== "/kt_launch_test"
      || !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw Error("Driver engagement requires an isolated disposable PostgreSQL database.");
    }
    const suffix = randomUUID();
    const [user, admin] = await Promise.all([
      prisma.user.create({ data: { role: "DRIVER", status: "ACTIVE", email: "driver-agreement-" + suffix + "@example.test" } }),
      prisma.user.create({ data: { role: "SUPER_ADMIN", status: "ACTIVE", email: "admin-agreement-" + suffix + "@example.test" } }),
    ]);
    ids.user = user.id; ids.admin = admin.id;
    const driver = await prisma.driverProfile.create({ data: {
      userId: user.id, driverCode: "AGREE-" + suffix.replaceAll("-", "").slice(0, 12),
      status: "PENDING_REVIEW",
    } });
    ids.driver = driver.id;
    expect(DriverEngagementSchema.safeParse({
      engagementType: "SALARIED", contractReference: "verified-contract-2026",
      effectiveFrom: "2026-02-30", reason: "Agreement reviewed against approved signed evidence.",
      expectedRevision: 0,
    }).success).toBe(false);
    const before = await prisma.driverProfile.findUniqueOrThrow({ where: { id: driver.id } });
    expect(before.engagementType).toBeNull();
    const input = {
      engagementType: "FREELANCE" as const,
      contractReference: "approved-freelance-contract-001",
      effectiveFrom: "2026-11-08", expectedRevision: 0,
      reason: "Signed independent courier service agreement was reviewed by driver operations.",
    };
    const result = await setDriverEngagement(driver.id, admin.id, input);
    expect(result).toMatchObject({ type: "FREELANCE", reference: input.contractReference, revision: 1, remunerationPolicyActivated: false });
    expect((await prisma.driverProfile.findUniqueOrThrow({ where: { id: driver.id } })).engagementEffectiveFrom?.toISOString())
      .toBe("2026-11-07T22:00:00.000Z");
    await expect(setDriverEngagement(driver.id, admin.id, input)).rejects.toBeInstanceOf(DriverEngagementConflict);
    const replacement = await setDriverEngagement(driver.id, admin.id, {
      ...input, engagementType: "SALARIED", contractReference: "approved-salaried-contract-002",
      expectedRevision: 1,
      reason: "Revised salaried employment contract signed and verified by driver operations.",
    });
    expect(replacement).toMatchObject({ type: "SALARIED", revision: 2, remunerationPolicyActivated: false });
    expect(await prisma.adminActivityLog.count({ where: { entityType: "Driver", entityId: driver.id, action: "UPDATE" } })).toBe(2);
    expect(await prisma.driverEarning.count({ where: { driverId: driver.id } })).toBe(0);
    expect(await prisma.ledgerJournal.count({ where: { correlationId: driver.id } })).toBe(0);
  });

  it("blocks per-delivery freelance commission accrual for SALARIED drivers on/after effective date while preserving historic FREELANCE settlements", async () => {
    await installSystemPermissionDefaults(prisma);
    await prisma.$transaction(async (tx) => {
      const pw = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" }, tx);
      await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }, tx);
      await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }, tx);
      await ensureLedgerAccount({ walletId: pw.id, code: "PLATFORM-COMMISSION-REVENUE-ZAR", purpose: "PLATFORM_REVENUE", category: "REVENUE", currency: "ZAR" }, tx);
    });
    const localTag = randomUUID().slice(0, 8);
    const [reviewer, customer, region] = await Promise.all([
      createUser(`sal-rev-${localTag}`, "SUPER_ADMIN"),
      createUser(`sal-cus-${localTag}`, "CUSTOMER"),
      createRegion(`sal-reg-${localTag}`),
    ]);
    const drv = await createDriver(`sal-drv-${localTag}`, region.id, 3);
    await prisma.driverProfile.update({ where: { id: drv.profile.id }, data: { onboardingStatus: "APPROVED" } });
    const effective = new Date();
    const yesterdaySastDate = new Date(effective.getTime() - 24 * 60 * 60_000).toISOString().slice(0, 10);
    await setDriverEngagement(drv.profile.id, ids.admin || reviewer.id, {
      engagementType: "SALARIED",
      contractReference: `salaried-contract-${localTag}`,
      effectiveFrom: yesterdaySastDate,
      expectedRevision: 0,
      reason: "Salaried courier employment agreement verified by HR and finance.",
    });

    const plan = await createCommissionPlan({
      subjectType: "COURIER_ORDER",
      scopeKey: "GLOBAL:COURIER_ORDER",
      basisType: "ORDER_TOTAL",
      effectiveFrom: new Date(Date.now() - 3600_000).toISOString(),
      calculationVersion: `sal-70-30-${localTag}`,
      rules: [{
        ruleCode: "PLATFORM_30PCT",
        allocationType: "PLATFORM_COMMISSION_REVENUE",
        beneficiaryType: "PLATFORM",
        calculationMethod: "PERCENTAGE_BPS",
        rateBasisPoints: 3000,
        priority: 1,
      }],
      actorUserId: reviewer.id,
      operationId: randomUUID(),
    });
    const subm = await submitCommissionPlan(plan.id, reviewer.id, randomUUID());
    const appr = await approveCommissionPlan(subm.id, reviewer.id === ids.admin ? reviewer.id : (await createUser(`sal-rev2-${localTag}`, "SUPER_ADMIN")).id, randomUUID());
    const actPlan = await activateCommissionPlan(appr.id, appr.approvedByUserId!, randomUUID());

    try {
      const q = await createPersistedQuote(customer, `sal-${localTag}`);
      const ord = await prisma.order.create({
        data: {
          orderNumber: `SAL-ORD-${localTag}`,
          source: "CUSTOMER",
          status: OrderStatus.DELIVERED,
          deliveryType: "SAME_DAY",
          currency: "ZAR",
          customerId: customer.id,
          deliveryRegionId: region.id,
          recipientName: "Salaried Recip",
          recipientPhone: "+27820000000",
          parcelCount: 1,
          pricingQuoteId: q.quote.id,
          priceEstimate: "115.00",
          pricingSubtotal: "100.00",
          pricingTaxAmount: "15.00",
          pricingTaxRate: "0.1500",
          pricingSnapshot: { tag: localTag, total: "115.00" },
        },
      });
      await seedVerifiedPaidOrderEvidence(prisma, { orderId: ord.id, amount: "115.00", customerId: customer.id, tag: localTag });
      const completedAt = new Date();
      const assign = await prisma.orderAssignment.create({
        data: { orderId: ord.id, driverProfileId: drv.profile.id, assignedByAdminId: reviewer.id, status: "COMPLETED", assignedAt: new Date(completedAt.getTime() - 60_000), acceptedAt: new Date(completedAt.getTime() - 30_000), completedAt, version: 1 },
      });
      await prisma.orderAssignmentEvent.create({ data: { assignmentId: assign.id, orderId: ord.id, driverProfileId: drv.profile.id, eventType: "ASSIGNMENT_COMPLETED", actorUserId: drv.user.id, actorRole: "DRIVER" } });
      await prisma.orderOperationalEvent.create({ data: { orderId: ord.id, assignmentId: assign.id, driverProfileId: drv.profile.id, eventType: "DELIVERY_COMPLETED", actorRole: "DRIVER", actorUserId: drv.user.id, statusBefore: OrderStatus.IN_TRANSIT, statusAfter: OrderStatus.DELIVERED } });
      await prisma.proofOfDelivery.create({ data: { orderId: ord.id, assignmentId: assign.id, driverProfileId: drv.profile.id, method: "ADMIN_MANUAL", recipientName: "Recip", deliveredAt: completedAt, createdByUserId: reviewer.id, createdByRole: "SUPER_ADMIN" } });

      const diag = await diagnoseDriverSettlementReadiness(ord.id);
      expect(diag?.settled).toBe(false);
      expect(diag?.blockerCode).toBe(SALARIED_DRIVER_EXCLUDED_CODE);
      await expect(produceDriverSettlement(ord.id)).rejects.toMatchObject({ code: SALARIED_DRIVER_EXCLUDED_CODE });
      expect(await prisma.driverEarning.count({ where: { orderId: ord.id } })).toBe(0);

      // Historic delivery completed BEFORE engagementEffectiveFrom remains settleable!
      const futureDriver = await createDriver(`fre-drv-${localTag}`, region.id, 3);
      await prisma.driverProfile.update({ where: { id: futureDriver.profile.id }, data: { onboardingStatus: "APPROVED" } });
      await setDriverEngagement(futureDriver.profile.id, reviewer.id, {
        engagementType: "SALARIED",
        contractReference: `salaried-future-${localTag}`,
        effectiveFrom: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString().slice(0, 10),
        expectedRevision: 0,
        reason: "Upcoming salaried start next week after freelance completion.",
      });
      const q2 = await createPersistedQuote(customer, `fre-${localTag}`);
      const ord2 = await prisma.order.create({
        data: {
          orderNumber: `FRE-ORD-${localTag}`,
          source: "CUSTOMER",
          status: OrderStatus.DELIVERED,
          deliveryType: "SAME_DAY",
          currency: "ZAR",
          customerId: customer.id,
          deliveryRegionId: region.id,
          recipientName: "Freelance Recip",
          recipientPhone: "+27820000000",
          parcelCount: 1,
          pricingQuoteId: q2.quote.id,
          priceEstimate: "115.00",
          pricingSubtotal: "100.00",
          pricingTaxAmount: "15.00",
          pricingTaxRate: "0.1500",
          pricingSnapshot: { tag: `${localTag}2`, total: "115.00" },
        },
      });
      await seedVerifiedPaidOrderEvidence(prisma, { orderId: ord2.id, amount: "115.00", customerId: customer.id, tag: `${localTag}2` });
      const comp2 = new Date();
      const assign2 = await prisma.orderAssignment.create({
        data: { orderId: ord2.id, driverProfileId: futureDriver.profile.id, assignedByAdminId: reviewer.id, status: "COMPLETED", assignedAt: new Date(comp2.getTime() - 60_000), acceptedAt: new Date(comp2.getTime() - 30_000), completedAt: comp2, version: 1 },
      });
      await prisma.orderAssignmentEvent.create({ data: { assignmentId: assign2.id, orderId: ord2.id, driverProfileId: futureDriver.profile.id, eventType: "ASSIGNMENT_COMPLETED", actorUserId: futureDriver.user.id, actorRole: "DRIVER" } });
      await prisma.orderOperationalEvent.create({ data: { orderId: ord2.id, assignmentId: assign2.id, driverProfileId: futureDriver.profile.id, eventType: "DELIVERY_COMPLETED", actorRole: "DRIVER", actorUserId: futureDriver.user.id, statusBefore: OrderStatus.IN_TRANSIT, statusAfter: OrderStatus.DELIVERED } });
      await prisma.proofOfDelivery.create({ data: { orderId: ord2.id, assignmentId: assign2.id, driverProfileId: futureDriver.profile.id, method: "ADMIN_MANUAL", recipientName: "Recip2", deliveredAt: comp2, createdByUserId: reviewer.id, createdByRole: "SUPER_ADMIN" } });
      void createHash;
      void Prisma;
      const settled = await produceDriverSettlement(ord2.id);
      expect(settled.publicReference).toBeTruthy();
      const earning = await prisma.driverEarning.findUniqueOrThrow({ where: { publicReference: settled.publicReference } });
      expect(earning.amount.toFixed(2)).toBe("80.50");
      expect(earning.attributedCommissionAmount.toFixed(2)).toBe("34.50");
    } finally {
      await prisma.commissionPlan.updateMany({ where: { id: actPlan.id }, data: { status: "RETIRED" } }).catch(() => {});
    }
  });
});
