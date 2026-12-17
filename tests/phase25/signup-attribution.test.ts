import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Prisma } from "@prisma/client";
import { bindPromoterReferralAtSignup } from "@/lib/promoters/signup-attribution";
import { generatePromoterCode, normalizePromoterCode, signPromoterReferralToken } from "@/lib/promoters/code-security";
import { canonicalPromoterFinding } from "@/lib/promoters/canonical-reconciliation";

vi.mock("@/lib/promoters/production-readiness", () => ({ assertPromotersGovernedReady: vi.fn().mockResolvedValue(undefined) }));
beforeEach(() => { process.env.PROMOTER_REFERRAL_HMAC_SECRET = "signup-attribution-test-secret-at-least-32-bytes"; });
function fixture() {
  const createdAt = new Date();
  const occurredAt = new Date(createdAt.getTime() - 1000);
  const token = signPromoterReferralToken({ touchReference: "touch-ref", programVersionReference: "version-ref", enrollmentReference: "enrollment-ref", destinationType: "CUSTOMER_REGISTRATION" });
  const touch = { id: "touch", referralCodeId: "code", promoterAccountId: "promoter", enrollmentId: "enrollment", programVersionId: "version", validityStatus: "VALID", destinationType: "CUSTOMER_REGISTRATION", occurredAt,
    promoterAccount: { userId: "promoter-user", status: "ACTIVE" },
    enrollment: { publicReference: "enrollment-ref", programVersionId: "version", promoterAccountId: "promoter", status: "ACTIVE" },
    programVersion: { id: "version", publicReference: "version-ref", program: { status: "ACTIVE", targetType: "CUSTOMER" }, status: "ACTIVE", startsAt: occurredAt, attributionWindowDays: 7 },
    referralCode: { id: "code", enrollmentId: "enrollment", promoterAccountId: "promoter", status: "ACTIVE", maximumAttributions: 1 },
  };
  const db = { $queryRaw: vi.fn(), promoterTouch: { findUnique: vi.fn().mockResolvedValue(touch) }, promoterAttribution: { findFirst: vi.fn().mockResolvedValue(null), count: vi.fn().mockResolvedValue(0), create: vi.fn().mockResolvedValue({ publicReference: "new-attribution" }) }, promoterEventIntent: { create: vi.fn() } };
  const subject = { type: "CUSTOMER" as const, id: "new-user", userId: "new-user", createdAt };
  return { db, tx: db as unknown as Prisma.TransactionClient, touch, token, subject };
}
describe("registration-bound KT50 acquisition", () => {
  it("binds the actual account and program window inside signup, with a durable intent", async () => {
    const { db, tx, touch, token, subject } = fixture();
    await bindPromoterReferralAtSignup(tx, token, subject);
    expect(db.$queryRaw).toHaveBeenCalledOnce();
    expect(db.promoterAttribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({ customerUserId: subject.id, storeId: null, driverProfileId: null, subjectKey: "CUSTOMER:new-user", expiresAt: new Date(touch.occurredAt.getTime() + 7 * 86400000) }) });
    expect(db.promoterEventIntent.create).toHaveBeenCalledOnce();
  });
  it("rejects self-referrals, destination mismatch, reuse, and exhausted codes", async () => {
    const { db, tx, touch, token, subject } = fixture();
    await expect(bindPromoterReferralAtSignup(tx, token, { ...subject, type: "DRIVER" })).rejects.toThrow();
    await expect(bindPromoterReferralAtSignup(tx, token, { ...subject, userId: touch.promoterAccount.userId })).rejects.toThrow();
    db.promoterAttribution.findFirst.mockResolvedValueOnce({ id: "prior" });
    await expect(bindPromoterReferralAtSignup(tx, token, subject)).rejects.toThrow();
    db.promoterAttribution.count.mockResolvedValueOnce(1);
    await expect(bindPromoterReferralAtSignup(tx, token, subject)).rejects.toThrow();
    expect(db.promoterAttribution.create).not.toHaveBeenCalled();
  });
  it("always generates a code in the valid alphabet", () => {
    for (let i = 0; i < 100; i++) expect(normalizePromoterCode(generatePromoterCode())).toMatch(/^[A-Z2-9]{16}$/);
  });
  it("does not clear a reconciliation when authoritative evidence is absent", async () => {
    const db = {} as Prisma.TransactionClient;
    await expect(canonicalPromoterFinding(db, { reason: "DUPLICATE_ATTRIBUTION" } as never)).resolves.toBeNull();
    await expect(canonicalPromoterFinding(db, { reason: "WALLET_LEDGER_MISMATCH" } as never)).resolves.toBeNull();
  });
});

it("binds a business signup only to its canonical profile, not the customer or store ID", async () => {
  const { db, tx, touch, subject } = fixture();
  touch.destinationType = "BUSINESS_REGISTRATION";
  touch.programVersion.program.targetType = "BUSINESS_CUSTOMER";
  const token = signPromoterReferralToken({ touchReference: "touch-ref", programVersionReference: "version-ref", enrollmentReference: "enrollment-ref", destinationType: "BUSINESS_REGISTRATION" });
  await bindPromoterReferralAtSignup(tx, token, { ...subject, type: "BUSINESS_CUSTOMER", id: "profile-id" });
  expect(db.promoterAttribution.create).toHaveBeenCalledWith({ data: expect.objectContaining({ subjectKey: "BUSINESS_CUSTOMER:profile-id", businessAccountId: "profile-id", customerUserId: null, storeId: null, driverProfileId: null }) });
});
