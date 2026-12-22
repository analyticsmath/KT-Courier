import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import type { SignupAgreement, SignupAgreementDisplay } from "./signup-agreement";

type Reader = Pick<Prisma.TransactionClient, "legalDocumentVersion">;
const documentSelect = { id: true, publicReference: true, version: true, content: true, contentHash: true, publishedAt: true, publishedByUserId: true } as const;

async function effectiveDocument(db: Reader, documentType: "TERMS_OF_SERVICE" | "PRIVACY_NOTICE", now: Date) {
  const row = await db.legalDocumentVersion.findFirst({
    where: { documentType, jurisdiction: "ZA", publicationStatus: "PUBLISHED", effectiveAt: { lte: now } },
    orderBy: [{ effectiveAt: "desc" }, { publishedAt: "desc" }, { id: "asc" }],
    select: documentSelect,
  });
  if (!row?.publishedAt || row.publishedAt > now || !row.publishedByUserId || !row.content?.trim() || createHash("sha256").update(row.content).digest("hex") !== row.contentHash) return null;
  return { id: row.id, reference: row.publicReference + ":" + row.contentHash, version: row.version, hash: row.contentHash };
}

export async function loadSignupAgreement(db: Reader = prisma, now = new Date()) {
  const [terms, privacy] = await Promise.all([effectiveDocument(db, "TERMS_OF_SERVICE", now), effectiveDocument(db, "PRIVACY_NOTICE", now)]);
  return terms && privacy ? { terms, privacy } : null;
}

export async function signupAgreementDisplay(): Promise<SignupAgreementDisplay | null> {
  const current = await loadSignupAgreement();
  if (!current) return null;
  return { terms: { reference: current.terms.reference, version: current.terms.version }, privacy: { reference: current.privacy.reference, version: current.privacy.version } };
}

export class SignupAgreementError extends Error {
  constructor(public readonly code: "SIGNUP_POLICY_UNAVAILABLE" | "SIGNUP_POLICY_CHANGED", message: string) { super(message); this.name = "SignupAgreementError"; }
}

export async function assertCurrentSignupAgreement(db: Reader, agreement: SignupAgreement) {
  const current = await loadSignupAgreement(db);
  if (!current) throw new SignupAgreementError("SIGNUP_POLICY_UNAVAILABLE", "Account registration requires published Terms and Privacy Notice. Please contact support.");
  if (current.terms.reference !== agreement.termsReference || current.privacy.reference !== agreement.privacyReference) {
    throw new SignupAgreementError("SIGNUP_POLICY_CHANGED", "The Terms or Privacy Notice changed. Refresh the signup page and review both current versions.");
  }
  return current;
}

/** Account creation and affirmative evidence commit or roll back together. No
 * birth date, identity document, marketing consent or raw request is collected. */
export async function recordSignupAgreement(tx: Prisma.TransactionClient, userId: string, agreement: SignupAgreement) {
  const current = await assertCurrentSignupAgreement(tx, agreement);
  const safeRequestEvidence = { source: "ACCOUNT_SIGNUP", adultAttested: true, capacityToContractAttested: true };
  const recorded = await tx.legalDocumentAcceptance.createMany({ data: [
    { documentVersionId: current.terms.id, userId, subjectReference: "TERMS_ACCEPTANCE", termsHash: current.terms.hash, evidenceType: "TERMS_ACCEPTANCE", safeRequestEvidence },
    { documentVersionId: current.privacy.id, userId, subjectReference: "PRIVACY_NOTICE_ACKNOWLEDGEMENT", termsHash: current.privacy.hash, evidenceType: "PRIVACY_NOTICE_ACKNOWLEDGEMENT", safeRequestEvidence },
  ] });
  if (recorded.count !== 2) throw new Error("Signup agreement evidence was not fully recorded.");
}
