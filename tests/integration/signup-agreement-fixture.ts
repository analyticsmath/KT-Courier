import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { loadSignupAgreement } from "@/lib/auth/signup-agreement.server";
import type { SignupAgreement } from "@/lib/auth/signup-agreement";
import { createLegalDocumentDraft, publishLegalDocumentVersion, retireLegalDocumentVersion } from "@/lib/services/legal-documents.service";
import { isSafeLocalTestDatabaseUrl } from "@/lib/testing/safe-postgres-validator";

/** Scoped to disposable PostgreSQL suites; no real business policy or approval. */
export async function prepareDisposableSignupAgreement(): Promise<{ agreement: SignupAgreement; retire: () => Promise<void> }> {
  if (process.env.NODE_ENV !== "test" || !isSafeLocalTestDatabaseUrl(process.env.DATABASE_URL)) throw new Error("Isolated test database required for signup agreements.");
  const marker = randomUUID();
  const actor = await prisma.user.create({ data: { email: `signup-policy-${marker}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
  const created: string[] = [];
  for (const documentType of ["TERMS_OF_SERVICE", "PRIVACY_NOTICE"]) {
    const at = new Date();
    const existing = await prisma.legalDocumentVersion.findFirst({ where: { documentType, jurisdiction: "ZA", publicationStatus: "PUBLISHED", effectiveAt: { lte: at } } });
    if (existing) continue;
    const draft = await createLegalDocumentDraft({ actorUserId: actor.id, documentType, jurisdiction: "ZA", version: marker, content: "Disposable registration fixture; not live policy or legal approval." });
    await publishLegalDocumentVersion({ actorUserId: actor.id, publicReference: String(draft.publicReference), operationId: `signup-fixture-${documentType}-${marker}`, effectiveAt: at });
    created.push(String(draft.publicReference));
  }
  const current = await loadSignupAgreement();
  if (!current) throw new Error("Disposable registration policies did not become effective.");
  return {
    agreement: { adult: true, capacityToContract: true, termsAccepted: true, privacyAcknowledged: true, termsReference: current.terms.reference, privacyReference: current.privacy.reference },
    retire: async () => {
      for (const reference of created) {
        const row = await prisma.legalDocumentVersion.findUnique({ where: { publicReference: reference } });
        if (row?.publicationStatus === "PUBLISHED") await retireLegalDocumentVersion({ actorUserId: actor.id, publicReference: reference, operationId: `signup-fixture-retire-${reference}` });
      }
    },
  };
}
