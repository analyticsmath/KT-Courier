import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { createDisposableDriverSettlement } from "@/scripts/e2e-driver-settlement-fixture";
import { accrueDriverEarning } from "@/lib/services/driver-earning-accrual.service";
import { releaseDriverEarning } from "@/lib/services/driver-earning-release.service";
import { getDriverEarningForOwner, listDriverEarningsForOwner } from "@/lib/services/driver-earning-query.service";
import { getDriverEarningSummaryForOwner } from "@/lib/services/driver-earning-summary.service";

describe("driver earning canonical services on isolated PostgreSQL", () => {
  it("rejects a mismatched payment reference without creating an earning or accrual journal", async () => {
    const source = await createDisposableDriverSettlement();
    await expect(accrueDriverEarning({ operationId: source.tag, snapshot: { ...source.snapshot, paymentPublicReference: "PAY-MISMATCHED-REFERENCE" } })).rejects.toMatchObject({ code: "DRIVER_EARNING_PAYMENT_INVALID" });
    expect(await prisma.driverEarning.count({ where: { assignmentId: source.assignment.id } })).toBe(0);
    expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } })).currentBalance.toFixed(2)).toBe("0.00");
  });
  it("posts exact balanced accrual, returns safe owner evidence and preserves source history", async () => {
    const source = await createDisposableDriverSettlement();
    const earning = await accrueDriverEarning({ operationId: source.tag, snapshot: source.snapshot });
    expect(earning).toMatchObject({ status: "ACCRUED", amount: "100.25", currency: "ZAR", settlementBasisAmount: "100.25", attributedCommissionAmount: "0.00" });
    const journal = await prisma.ledgerJournal.findUniqueOrThrow({ where: { reference: earning.accrualLedgerJournalReference }, include: { entries: true } });
    expect(journal.entries).toHaveLength(2); expect(journal.totalDebits.toFixed(2)).toBe("100.25"); expect(journal.totalCredits.toFixed(2)).toBe("100.25");
    const detail = await getDriverEarningForOwner(source.driverUser.id, earning.publicReference);
    expect(detail).toMatchObject({ originalEarningAmount: "100.25", availablePayableAmount: "100.25", refundReservedAmount: "0.00", releasedAmount: "0.00", productionLock: { active: false, blockReason: null } });
    expect(detail?.history.map(event => event.reasonCode)).toEqual(["ACCRUAL_POSTED", "COMMISSION_CHARGES_ATTRIBUTED"]);
    for (const field of ["id", "driverId", "walletId", "payableAccountId", "paymentId", "customer", "journals", "safeMetadata", "latitude", "proofOfDelivery"]) expect(detail).not.toHaveProperty(field);
    expect(JSON.stringify(detail)).not.toMatch(/PRIVATE_CUSTOMER|PRIVATE_RECIPIENT|PRIVATE_POD/);
    expect(await getDriverEarningSummaryForOwner(source.driverUser.id)).toMatchObject({ totalAccrued: "100.25", payableBalance: "100.25", refundReserved: "0.00", releaseEligible: "100.25", releasedToOwnerWithdrawable: "0.00" });
  });
  it("concurrent same-operation accrual yields one earning, journal and financial projection", async () => {
    const source = await createDisposableDriverSettlement();
    const command = { operationId: source.tag, snapshot: source.snapshot };
    const results = await Promise.all([accrueDriverEarning(command), accrueDriverEarning(command), accrueDriverEarning(command)]);
    expect(new Set(results.map(row => row.id)).size).toBe(1);
    expect(await prisma.driverEarning.count({ where: { assignmentId: source.assignment.id } })).toBe(1);
    expect(await prisma.ledgerJournal.count({ where: { sourceReference: `DRIVER-EARNING:${results[0]!.publicReference}:ACCRUE` } })).toBe(1);
    expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } })).currentBalance.toFixed(2)).toBe("100.25");
    const before = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } });
    await expect(accrueDriverEarning({ ...command, snapshot: { ...source.snapshot, driverSettlementBasisAmount: "101.25", netDriverEarningAmount: "101.25" } })).rejects.toMatchObject({ code: "DRIVER_EARNING_IDEMPOTENCY_CONFLICT" });
    expect(await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } })).toEqual(before);
  });
  it("release transfers exact liability once and retains immutable accrual/history", async () => {
    const source = await createDisposableDriverSettlement({ amount: "25.40" });
    const earning = await accrueDriverEarning({ operationId: source.tag, snapshot: source.snapshot });
    const input = { earningId: earning.id, operationId: `${source.tag}:release` };
    expect(await releaseDriverEarning(input)).toMatchObject({ status: "RELEASED", releasedAmount: "25.40", idempotent: false });
    const canonical = await prisma.driverEarning.findUniqueOrThrow({ where: { id: earning.id }, include: { releaseLedgerJournal: true } });
    expect(canonical.releaseLedgerJournal).not.toBeNull();
    expect(await releaseDriverEarning(input)).toMatchObject({ releaseLedgerJournalReference: canonical.releaseLedgerJournal!.reference, idempotent: true });
    expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } })).currentBalance.toFixed(2)).toBe("0.00");
    expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.ownerWithdrawable.id } })).currentBalance.toFixed(2)).toBe("25.40");
    expect(await getDriverEarningSummaryForOwner(source.driverUser.id)).toMatchObject({ totalAccrued: "25.40", payableBalance: "0.00", releasedToOwnerWithdrawable: "25.40" });
    expect((await getDriverEarningForOwner(source.driverUser.id, earning.publicReference))?.history.map(event => event.reasonCode)).toEqual(["ACCRUAL_POSTED", "COMMISSION_CHARGES_ATTRIBUTED", "RELEASE_COMPLETED"]);
    expect(await prisma.ledgerJournal.findUnique({ where: { reference: earning.accrualLedgerJournalReference } })).not.toBeNull();
  });
  it("foreign owners and suspended drivers cannot read another driver's earning", async () => {
    const [first, other] = await Promise.all([createDisposableDriverSettlement(), createDisposableDriverSettlement()]);
    const earning = await accrueDriverEarning({ operationId: first.tag, snapshot: first.snapshot });
    expect(await getDriverEarningForOwner(other.driverUser.id, earning.publicReference)).toBeNull();
    expect((await listDriverEarningsForOwner(other.driverUser.id, { page: 1, pageSize: 20 })).data).toEqual([]);
    await prisma.driverProfile.update({ where: { id: first.driver.id }, data: { status: "SUSPENDED" } });
    await expect(getDriverEarningForOwner(first.driverUser.id, earning.publicReference)).rejects.toMatchObject({ code: "DRIVER_EARNING_FORBIDDEN" });
    await expect(getDriverEarningSummaryForOwner(first.driverUser.id)).rejects.toMatchObject({ code: "DRIVER_EARNING_FORBIDDEN" });
  });
  it("earning write failure rolls back journal posting and balances", async () => {
    const source = await createDisposableDriverSettlement();
    const before = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } });
    const identifier = `closure_driver_earning_${randomUUID().replaceAll("-", "")}`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${identifier}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."assignmentId" = '${source.assignment.id}' THEN RAISE EXCEPTION 'DISPOSABLE_DRIVER_EARNING_WRITE_FAILURE'; END IF; RETURN NEW; END $$`);
    try {
      await prisma.$executeRawUnsafe(`CREATE TRIGGER "${identifier}" BEFORE INSERT ON "DriverEarning" FOR EACH ROW EXECUTE FUNCTION "${identifier}"()`);
      await expect(accrueDriverEarning({ operationId: source.tag, snapshot: source.snapshot })).rejects.toThrow("DISPOSABLE_DRIVER_EARNING_WRITE_FAILURE");
      expect(await prisma.driverEarning.count({ where: { assignmentId: source.assignment.id } })).toBe(0);
      expect(await prisma.ledgerJournal.count({ where: { type: "DRIVER_EARNING_ACCRUAL", metadata: { path: ["assignmentReference"], equals: source.snapshot.assignmentPublicReference } } })).toBe(0);
      expect(await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: source.accounts.account.id } })).toEqual(before);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${identifier}" ON "DriverEarning"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION "${identifier}"()`);
    }
  });
  // Source facts are synthetic. Provider verification, physical delivery and
  // production financial approval require their independent acceptance gates.
});

import { runEarningLifecycleBatch } from "@/lib/services/earning-lifecycle-batch.service";
import { CLEARANCE_POLICY_KEY } from "@/lib/earnings/clearance-policy";
import { produceDriverSettlement } from "@/lib/services/driver-settlement-producer.service";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";

describe("real courier settlement producer on isolated PostgreSQL", () => {
  it("derives approved deductions from a real quote, commits once under concurrency and rolls back commission if earning fails", async () => {
    const completedAt = new Date("2001-01-01T12:00:00.000Z");
    const tag = randomUUID();
    const creator = await prisma.user.create({ data: { email: `producer-creator-${tag}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
    const reviewer = await prisma.user.create({ data: { email: `producer-reviewer-${tag}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
    const platform = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
    await ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-COMMISSION-REVENUE-ZAR", purpose: "PLATFORM_REVENUE", category: "REVENUE", currency: "ZAR" });
    await prisma.commissionPlan.create({ data: { publicReference: `CP-PRODUCER-${tag}`, subjectType: "COURIER_ORDER", scopeKey: "GLOBAL:COURIER_ORDER", currency: "ZAR", status: "ACTIVE", versionNumber: 1, basisType: "ORDER_TOTAL", calculationVersion: "producer-proof-v1", effectiveFrom: new Date("2001-01-01T00:00:00Z"), effectiveUntil: new Date("2001-01-02T00:00:00Z"), approvedAt: new Date("2000-12-01T00:00:00Z"), approvedByUserId: reviewer.id, createdByUserId: creator.id, rules: { create: { publicReference: `CR-PRODUCER-${tag}`, ruleCode: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 1000, priority: 1, isRequired: true } } } });
    async function source(options: { paymentAmount?: string; paymentStatus?: "SUCCEEDED" | "PROCESSING" } = {}) {
      const s = await createDisposableDriverSettlement(options);
      const quote = await prisma.pricingQuote.create({ data: { status: "USED", ownerType: "CUSTOMER", ownerId: s.customer.id, deliveryType: "SAME_DAY", currency: "ZAR", calculationVersion: "producer-proof-v1", inputHash: s.tag, distanceMeters: 1000, rawDistanceKm: "1.0000", billableDistanceKm: "1.0000", subtotal: "100.25", taxRate: "0.0000", taxAmount: "0.00", total: "100.25", inputSnapshot: {}, ruleSnapshot: {}, regionSnapshot: {}, taxSnapshot: {}, expiresAt: completedAt, usedAt: completedAt } });
      await prisma.order.update({ where: { id: s.order.id }, data: { pricingQuoteId: quote.id } });
      await prisma.orderAssignment.update({ where: { id: s.assignment.id }, data: { completedAt } });
      await prisma.proofOfDelivery.update({ where: { id: s.pod.id }, data: { deliveredAt: completedAt } });
      return s;
    }
    const s = await source();
    const planAtCompletion = await prisma.commissionPlan.findMany({
      where: {
        subjectType: "COURIER_ORDER",
        scopeKey: "GLOBAL:COURIER_ORDER",
        status: "ACTIVE",
        currency: "ZAR",
        effectiveFrom: { lte: completedAt },
        OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: completedAt } }],
      },
    });
    expect(planAtCompletion).toHaveLength(1);
    const results = await Promise.all([produceDriverSettlement(s.order.id), produceDriverSettlement(s.order.id)]);
    expect(new Set(results.map(r => r.publicReference)).size).toBe(1);
    const earning = await prisma.driverEarning.findFirstOrThrow({ where: { orderId: s.order.id } });
    const expectedOperationId = `driver-settlement:${createHash("sha256").update(s.order.id).digest("hex")}:v1`;
    expect(earning.creationIdempotencyKey).toBe(expectedOperationId);
    expect(earning.amount.toFixed(2)).toBe("90.22");
    expect(earning.attributedCommissionAmount.toFixed(2)).toBe("10.03");
    expect(earning.releaseEligibleAt).toBeNull();
    expect(await prisma.commissionAccrual.count({ where: { subjectId: s.order.id } })).toBe(1);
    expect(await prisma.driverEarning.count({ where: { orderId: s.order.id } })).toBe(1);
    await expect(produceDriverSettlement(s.order.id)).resolves.toMatchObject({ publicReference: earning.publicReference, replayed: true });
    const failed = await source();
    const identifier = `producer_failure_${randomUUID().replaceAll("-", "")}`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION "${identifier}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."orderId" = '${failed.order.id}' THEN RAISE EXCEPTION 'PRODUCER_EARNING_WRITE_FAILURE'; END IF; RETURN NEW; END $$`);
    try {
      await prisma.$executeRawUnsafe(`CREATE TRIGGER "${identifier}" BEFORE INSERT ON "DriverEarning" FOR EACH ROW EXECUTE FUNCTION "${identifier}"()`);
      await expect(produceDriverSettlement(failed.order.id)).rejects.toThrow("PRODUCER_EARNING_WRITE_FAILURE");
      expect(await prisma.commissionAccrual.count({ where: { subjectId: failed.order.id } })).toBe(0);
      expect(await prisma.driverEarning.count({ where: { orderId: failed.order.id } })).toBe(0);
      expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: failed.accounts.account.id } })).currentBalance.toFixed(2)).toBe("0.00");
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${identifier}" ON "DriverEarning"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION "${identifier}"()`);
    }
    const unfunded = await source({ paymentAmount: "50.00" });
    await expect(produceDriverSettlement(unfunded.order.id)).rejects.toMatchObject({ code: "DRIVER_EARNING_PAYMENT_INVALID" });
    expect(await prisma.commissionAccrual.count({ where: { subjectId: unfunded.order.id } })).toBe(0);
    const paymentless = await source({ paymentStatus: "PROCESSING" });
    expect(await prisma.payment.count({ where: { orderId: paymentless.order.id, status: "SUCCEEDED" } })).toBe(0);
    await expect(produceDriverSettlement(paymentless.order.id)).rejects.toMatchObject({ code: "DRIVER_EARNING_INVALID_SNAPSHOT" });
    expect(await prisma.commissionAccrual.count({ where: { subjectId: paymentless.order.id } })).toBe(0);
    expect(await prisma.driverEarning.count({ where: { orderId: paymentless.order.id } })).toBe(0);
    // Synthetic isolated PostgreSQL proof: the actual worker path must produce,
    // clear and release the exact liability without external transfers.
    const automatic = await source();
    const cursorKey = "finance.earning_lifecycle_cursor.v1";
    const priorPolicy = await prisma.systemSetting.findUnique({ where: { key: CLEARANCE_POLICY_KEY } });
    const priorCursor = await prisma.systemSetting.findUnique({ where: { key: cursorKey } });
    try {
      const policy = { version: `synthetic-${tag}`, effectiveFrom: "2000-12-01T00:00:00.000Z", storeHoldHours: 0, driverHoldHours: 0, reason: "Synthetic independent clearance acceptance only", submittedByUserId: s.customer.id, submittedAt: "2000-12-01T00:00:00.000Z", reviewedByUserId: reviewer.id, reviewedAt: "2000-12-02T00:00:00.000Z" };
      await prisma.systemSetting.upsert({ where: { key: CLEARANCE_POLICY_KEY }, create: { key: CLEARANCE_POLICY_KEY, label: "Synthetic clearance policy", type: "JSON", value: policy }, update: { value: policy } });
      await prisma.systemSetting.deleteMany({ where: { key: cursorKey } });
      await runEarningLifecycleBatch({ mode: "DRY_RUN", batchSize: 25 });
      expect(await prisma.driverEarning.count({ where: { orderId: automatic.order.id } })).toBe(0);
      expect(await prisma.systemSetting.findUnique({ where: { key: cursorKey } })).toBeNull();
      // Bounded cursor passes can encounter earlier blocked synthetic sources.
      for (let pass = 0; pass < 5; pass++) {
        await runEarningLifecycleBatch({ mode: "APPLY", batchSize: 25 });
        const row = await prisma.driverEarning.findFirst({ where: { orderId: automatic.order.id } });
        if (row?.status === "RELEASED") break;
      }
      const released = await prisma.driverEarning.findFirstOrThrow({ where: { orderId: automatic.order.id } });
      expect(released.status).toBe("RELEASED"); expect(released.releasedAmount.toFixed(2)).toBe("90.22");
      expect(released.releaseEligibleAt?.toISOString()).toBe(completedAt.toISOString());
      const account = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: automatic.accounts.ownerWithdrawable.id } });
      expect(account.currentBalance.toFixed(2)).toBe("90.22");
      await runEarningLifecycleBatch({ mode: "APPLY", batchSize: 25 });
      expect(await prisma.driverEarning.count({ where: { orderId: automatic.order.id } })).toBe(1);
      expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: account.id } })).currentBalance.toFixed(2)).toBe("90.22");
      expect(await prisma.commissionAccrual.count({ where: { subjectId: unfunded.order.id } })).toBe(0);
    } finally {
      for (const [key, prior] of [[CLEARANCE_POLICY_KEY, priorPolicy], [cursorKey, priorCursor]] as const) {
        if (prior) await prisma.systemSetting.update({ where: { key }, data: { value: prior.value! } });
        else await prisma.systemSetting.deleteMany({ where: { key } });
      }
    }
  }, 30_000);

  it("rejects missing, overlapping, and expired historical global plans without accrual", async () => {
    const activePlans = await prisma.commissionPlan.findMany({
      where: { subjectType: "COURIER_ORDER", scopeKey: "GLOBAL:COURIER_ORDER", currency: "ZAR", status: "ACTIVE" },
      select: { effectiveFrom: true },
    });
    const earliestActiveStart = activePlans.reduce<number | null>((earliest, plan) =>
      earliest === null || plan.effectiveFrom.getTime() < earliest ? plan.effectiveFrom.getTime() : earliest, null);
    const missingAt = new Date((earliestActiveStart ?? Date.UTC(2001, 0, 1)) - 365 * 86_400_000);
    const overlapAt = new Date(missingAt.getTime() + 86_400_000);
    const expiredAt = new Date(missingAt.getTime() + 3 * 86_400_000);
    const maker = await prisma.user.create({ data: { email: `producer-plan-maker-${randomUUID()}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
    const reviewer = await prisma.user.create({ data: { email: `producer-plan-reviewer-${randomUUID()}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
    const maxPlan = await prisma.commissionPlan.aggregate({
      where: { subjectType: "COURIER_ORDER", scopeKey: "GLOBAL:COURIER_ORDER", currency: "ZAR" },
      _max: { versionNumber: true },
    });
    let versionNumber = maxPlan._max.versionNumber ?? 0;

    async function historicalSource(completedAt: Date) {
      const s = await createDisposableDriverSettlement();
      const quote = await prisma.pricingQuote.create({ data: { status: "USED", ownerType: "CUSTOMER", ownerId: s.customer.id, deliveryType: "SAME_DAY", currency: "ZAR", calculationVersion: "producer-plan-window-v1", inputHash: s.tag, distanceMeters: 1000, rawDistanceKm: "1.0000", billableDistanceKm: "1.0000", subtotal: "100.25", taxRate: "0.0000", taxAmount: "0.00", total: "100.25", inputSnapshot: {}, ruleSnapshot: {}, regionSnapshot: {}, taxSnapshot: {}, expiresAt: completedAt, usedAt: completedAt } });
      await prisma.order.update({ where: { id: s.order.id }, data: { pricingQuoteId: quote.id } });
      await prisma.orderAssignment.update({ where: { id: s.assignment.id }, data: { completedAt } });
      await prisma.proofOfDelivery.update({ where: { id: s.pod.id }, data: { deliveredAt: completedAt } });
      return s;
    }

    async function activePlan(publicReference: string, effectiveFrom: Date, effectiveUntil: Date | null) {
      versionNumber += 1;
      return prisma.commissionPlan.create({
        data: {
          publicReference,
          subjectType: "COURIER_ORDER",
          scopeKey: "GLOBAL:COURIER_ORDER",
          currency: "ZAR",
          status: "ACTIVE",
          versionNumber,
          basisType: "ORDER_TOTAL",
          calculationVersion: "producer-plan-window-v1",
          effectiveFrom,
          effectiveUntil,
          approvedAt: new Date(effectiveFrom.getTime() - 86_400_000),
          approvedByUserId: reviewer.id,
          createdByUserId: maker.id,
          rules: { create: { publicReference: `${publicReference}-RULE`, ruleCode: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 1000, priority: 1, isRequired: true } },
        },
      });
    }

    const missing = await historicalSource(missingAt);
    await expect(produceDriverSettlement(missing.order.id)).rejects.toMatchObject({ code: "DRIVER_EARNING_INVALID_SNAPSHOT" });

    const overlap = await historicalSource(overlapAt);
    await activePlan(`CP-OVERLAP-A-${randomUUID()}`, new Date(overlapAt.getTime() - 86_400_000), new Date(overlapAt.getTime() + 86_400_000));
    await expect(activePlan(`CP-OVERLAP-B-${randomUUID()}`, new Date(overlapAt.getTime() - 1), new Date(overlapAt.getTime() + 86_400_000)))
      .rejects.toThrow("active commission plan effective periods overlap");
    expect(await prisma.commissionPlan.count({
      where: {
        subjectType: "COURIER_ORDER",
        scopeKey: "GLOBAL:COURIER_ORDER",
        currency: "ZAR",
        status: "ACTIVE",
        effectiveFrom: { lte: overlapAt },
        OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: overlapAt } }],
      },
    })).toBe(1);

    const expired = await historicalSource(expiredAt);
    await activePlan(`CP-EXPIRED-${randomUUID()}`, new Date(expiredAt.getTime() - 86_400_000), expiredAt);
    await expect(produceDriverSettlement(expired.order.id)).rejects.toMatchObject({ code: "DRIVER_EARNING_INVALID_SNAPSHOT" });

    for (const orderId of [missing.order.id, overlap.order.id, expired.order.id]) {
      expect(await prisma.commissionAccrual.count({ where: { subjectId: orderId } })).toBe(0);
      expect(await prisma.driverEarning.count({ where: { orderId } })).toBe(0);
    }
  }, 30_000);

  it("rejects a self-approved commission plan without creating commission accruals or driver earnings", async () => {
    const completedAt = new Date("2001-01-05T12:00:00.000Z");
    const tag = randomUUID();
    const selfApprover = await prisma.user.create({ data: { email: `producer-self-${tag}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
    const platform = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
    await ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-COMMISSION-REVENUE-ZAR", purpose: "PLATFORM_REVENUE", category: "REVENUE", currency: "ZAR" });
    const maxPlan = await prisma.commissionPlan.aggregate({
      where: { subjectType: "COURIER_ORDER", scopeKey: "GLOBAL:COURIER_ORDER", currency: "ZAR" },
      _max: { versionNumber: true },
    });
    await prisma.commissionPlan.create({
      data: {
        publicReference: `CP-SELF-${tag}`,
        subjectType: "COURIER_ORDER",
        scopeKey: "GLOBAL:COURIER_ORDER",
        currency: "ZAR",
        status: "ACTIVE",
        versionNumber: (maxPlan._max.versionNumber ?? 0) + 1,
        basisType: "ORDER_TOTAL",
        calculationVersion: "producer-proof-v1",
        effectiveFrom: new Date("2001-01-05T00:00:00Z"),
        effectiveUntil: new Date("2001-01-06T00:00:00Z"),
        approvedAt: new Date("2001-01-04T00:00:00Z"),
        approvedByUserId: selfApprover.id,
        createdByUserId: selfApprover.id,
        rules: { create: { publicReference: `CR-SELF-${tag}`, ruleCode: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 1000, priority: 1, isRequired: true } },
      },
    });
    const s = await createDisposableDriverSettlement();
    const quote = await prisma.pricingQuote.create({ data: { status: "USED", ownerType: "CUSTOMER", ownerId: s.customer.id, deliveryType: "SAME_DAY", currency: "ZAR", calculationVersion: "producer-proof-v1", inputHash: s.tag, distanceMeters: 1000, rawDistanceKm: "1.0000", billableDistanceKm: "1.0000", subtotal: "100.25", taxRate: "0.0000", taxAmount: "0.00", total: "100.25", inputSnapshot: {}, ruleSnapshot: {}, regionSnapshot: {}, taxSnapshot: {}, expiresAt: completedAt, usedAt: completedAt } });
    await prisma.order.update({ where: { id: s.order.id }, data: { pricingQuoteId: quote.id } });
    await prisma.orderAssignment.update({ where: { id: s.assignment.id }, data: { completedAt } });
    await prisma.proofOfDelivery.update({ where: { id: s.pod.id }, data: { deliveredAt: completedAt } });
    await expect(produceDriverSettlement(s.order.id)).rejects.toMatchObject({ code: "DRIVER_EARNING_INVALID_SNAPSHOT" });
    expect(await prisma.commissionAccrual.count({ where: { subjectId: s.order.id } })).toBe(0);
    expect(await prisma.driverEarning.count({ where: { orderId: s.order.id } })).toBe(0);
  }, 30_000);
});
