import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { vi } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";

// Only the activation boundary is substituted in this test module. Every
// service lookup and mutation uses the migrated disposable PostgreSQL DB.
vi.mock("@/lib/promoters/production-readiness", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/promoters/production-readiness")>(),
  resolvePromotersGovernedReady: vi.fn(async () => true),
  assertPromotersGovernedReady: vi.fn(async () => undefined),
}));

export type Phase25Db = Prisma.TransactionClient & {
  $transaction: <T>(action: (tx: Phase25Db) => Promise<T>) => Promise<T>;
};

/** Roll back all test fixtures, including append-only evidence, rather than
 * deleting immutable rows. These tests demonstrate service and persistence
 * behaviour, not independent transaction commits or competing connections. */
export async function withDisposablePhase25Scenario(action: (db: Phase25Db, marker: string) => Promise<void>) {
  requireDisposableStoreSettlementDatabase();
  if (process.env.PHASE25_DISPOSABLE_DATABASE_URL && process.env.PHASE25_DISPOSABLE_DATABASE_URL !== process.env.DATABASE_URL) {
    throw new Error("Phase 25 database URL must be the guarded disposable DATABASE_URL.");
  }
  const rollback = new Error("Rollback isolated Phase 25 scenario");
  const previousSecret = process.env.PROMOTER_REFERRAL_HMAC_SECRET;
  process.env.PROMOTER_REFERRAL_HMAC_SECRET = `disposable-test-only-${randomUUID()}`;
  try {
    await prisma.$transaction(async (tx) => {
      // Service transaction callbacks share the enclosing rollback boundary.
      // A savepoint preserves rollback semantics for a rejected sub-operation.
      let sequence = 0;
      const db = new Proxy(tx, {
        get(target, key) {
          if (key !== "$transaction") return Reflect.get(target, key);
          return async <T>(work: (transaction: Phase25Db) => Promise<T>): Promise<T> => {
            const savepoint = `phase25_${++sequence}`;
            await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
            try {
              const result = await work(db);
              await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
              return result;
            } catch (error) {
              await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
              throw error;
            }
          };
        },
      }) as Phase25Db;
      await action(db, `p25-${randomUUID()}`);
      throw rollback;
    }, { timeout: 30_000, maxWait: 5_000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    if (previousSecret === undefined) delete process.env.PROMOTER_REFERRAL_HMAC_SECRET;
    else process.env.PROMOTER_REFERRAL_HMAC_SECRET = previousSecret;
    await prisma.$disconnect();
  }
}

export async function phase25User(db: Phase25Db, marker: string, role: "PROMOTER" | "CUSTOMER" | "ADMIN" | "SUPER_ADMIN" = "PROMOTER") {
  return db.user.create({ data: { email: `${marker}@example.test`, role, status: "ACTIVE", createdAt: new Date() } });
}

export async function phase25Enrolment(db: Phase25Db, marker: string) {
  const user = await phase25User(db, marker);
  const account = await db.promoterAccount.create({ data: { publicReference: `${marker}-account`, userId: user.id, legalName: "Disposable promoter", status: "ACTIVE" } });
  const program = await db.promoterProgram.create({ data: { publicReference: `${marker}-program`, code: marker.toUpperCase(), name: "Disposable programme", targetType: "CUSTOMER", status: "ACTIVE" } });
  const version = await db.promoterProgramVersion.create({ data: { publicReference: `${marker}-version`, programId: program.id, versionNumber: 1, status: "ACTIVE", attributionWindowDays: 30, qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", qualificationHoldDays: 7, commissionPlanVersionId: "disposable-test", geographicPolicyVersion: "test", fraudPolicyVersion: "test", disclosurePolicyVersion: "test", reversalPolicyVersion: "test", legalTermsVersion: "test", startsAt: new Date(Date.now() - 86400000) } });
  const enrollment = await db.promoterEnrollment.create({ data: { publicReference: `${marker}-enrolment`, promoterAccountId: account.id, programVersionId: version.id, status: "ACTIVE", operationId: `${marker}-enrol`, requestHash: marker } });
  return { user, account, program, version, enrollment };
}

export async function phase25Attribution(db: Phase25Db, marker: string, options: { existingCustomer?: Awaited<ReturnType<typeof phase25User>>; validityStatus?: "VALID" | "INVALID" } = {}) {
  const fixture = await phase25Enrolment(db, marker);
  const touch = await db.promoterTouch.create({ data: { publicReference: `${marker}-touch`, promoterAccountId: fixture.account.id, enrollmentId: fixture.enrollment.id, programVersionId: fixture.version.id, touchType: "LINK_VISIT", validityStatus: options.validityStatus ?? "VALID", destinationType: "CUSTOMER_REGISTRATION", occurredAt: new Date((options.existingCustomer?.createdAt.getTime() ?? Date.now()) - 5000), operationId: `${marker}-touch`, requestHash: marker } });
  const customer = options.existingCustomer ?? await phase25User(db, `${marker}-customer`, "CUSTOMER");
  const attribution = await db.promoterAttribution.create({ data: { publicReference: `${marker}-attribution`, promoterAccountId: fixture.account.id, enrollmentId: fixture.enrollment.id, programVersionId: fixture.version.id, touchId: touch.id, subjectType: "CUSTOMER", customerUserId: customer.id, subjectKey: `CUSTOMER:${customer.id}`, attributedAt: customer.createdAt, expiresAt: new Date(Date.now() + 86400000), operationId: `${marker}-attribution`, requestHash: marker } });
  return { ...fixture, touch, customer, attribution };
}

export async function phase25HeldEarning(db: Phase25Db, marker: string) {
  const fixture = await phase25Attribution(db, marker);
  const holdUntil = new Date(Date.now() + 86400000);
  const qualification = await db.promoterQualification.create({ data: { publicReference: `${marker}-qualification`, attributionId: fixture.attribution.id, programVersionId: fixture.version.id, status: "QUALIFIED_HELD", qualifyingEventType: fixture.version.qualifyingEventType, qualifyingAmount: "100.00", qualifiedAt: new Date(), holdUntil, evidenceFingerprint: marker, operationId: `${marker}-qualification`, requestHash: marker } });
  const earning = await db.promoterEarning.create({ data: { publicReference: `${marker}-earning`, promoterAccountId: fixture.account.id, qualificationId: qualification.id, commissionPlanVersionId: fixture.version.commissionPlanVersionId, status: "ACCRUED_HELD", grossAmount: "5.00", holdUntil, operationId: `${marker}-earning`, requestHash: marker } });
  return { ...fixture, qualification, earning };
}
