import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { assertCurrentSignupAgreement, recordSignupAgreement } from "@/lib/auth/signup-agreement.server";
import { SignupAgreementSchema } from "@/lib/auth/signup-agreement";

const content = "Disposable published policy";
const hash = createHash("sha256").update(content).digest("hex");
const agreement = { adult: true, capacityToContract: true, termsAccepted: true, privacyAcknowledged: true, termsReference: "terms:" + hash, privacyReference: "privacy:" + hash } as const;
function testDb() {
  const db = {
    legalDocumentVersion: { findFirst: vi.fn(async ({ where }: { where: { documentType: string } }) => {
      const reference = where.documentType === "TERMS_OF_SERVICE" ? "terms" : "privacy";
      return { id: reference + "-id", publicReference: reference, version: "v1", contentHash: hash, content, publishedAt: new Date("2026-01-01"), publishedByUserId: "publisher" };
    }) },
    legalDocumentAcceptance: { createMany: vi.fn().mockResolvedValue({ count: 2 }) },
  };
  return { db, tx: db as unknown as Prisma.TransactionClient };
}
describe("registration eligibility and immutable agreement evidence", () => {
  it("requires affirmative adult capacity, terms acceptance and separate privacy acknowledgement", () => {
    expect(SignupAgreementSchema.safeParse(agreement).success).toBe(true);
    for (const flag of ["adult", "capacityToContract", "termsAccepted", "privacyAcknowledged"]) {
      expect(SignupAgreementSchema.safeParse({ ...agreement, [flag]: false }).success).toBe(false);
    }
    expect(SignupAgreementSchema.safeParse({ ...agreement, marketingConsent: true }).success).toBe(false);
  });
  it("rejects stale or fabricated references and unverified content", async () => {
    const { db, tx } = testDb();
    await expect(assertCurrentSignupAgreement(tx, { ...agreement, termsReference: "old" })).rejects.toMatchObject({ code: "SIGNUP_POLICY_CHANGED" });
    db.legalDocumentVersion.findFirst.mockResolvedValue({ id: "bad", publicReference: "bad", version: "v2", contentHash: hash, content: "tampered", publishedAt: new Date("2026-01-01"), publishedByUserId: "publisher" });
    await expect(assertCurrentSignupAgreement(tx, agreement)).rejects.toMatchObject({ code: "SIGNUP_POLICY_UNAVAILABLE" });
  });
  it("records the two exact policy versions inside the account transaction without identity or marketing data", async () => {
    const { db, tx } = testDb();
    await recordSignupAgreement(tx, "new-user", agreement);
    expect(db.legalDocumentAcceptance.createMany).toHaveBeenCalledWith({ data: [
      { documentVersionId: "terms-id", userId: "new-user", subjectReference: "TERMS_ACCEPTANCE", termsHash: hash, evidenceType: "TERMS_ACCEPTANCE", safeRequestEvidence: { source: "ACCOUNT_SIGNUP", adultAttested: true, capacityToContractAttested: true } },
      { documentVersionId: "privacy-id", userId: "new-user", subjectReference: "PRIVACY_NOTICE_ACKNOWLEDGEMENT", termsHash: hash, evidenceType: "PRIVACY_NOTICE_ACKNOWLEDGEMENT", safeRequestEvidence: { source: "ACCOUNT_SIGNUP", adultAttested: true, capacityToContractAttested: true } },
    ] });
  });
});
