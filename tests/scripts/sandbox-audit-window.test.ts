import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { computeSandboxProvenanceDigest } from "@/lib/payments/sandbox-acceptance.service";
import { captureBoundedOperationalEvidence, computeDeterministicBoundedTableHashWithQuery } from "@/scripts/audit-reviewed-production";
import { evaluateAuditComparison } from "@/services/release-authority/src/audit-receipt.mjs";

it("separates an independently reviewed sandbox window from real commerce without trusting a payment label", async () => {
  const db = new PGlite();
  const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
  const sha = "a".repeat(40);
  const since = "2026-12-19T12:00:00Z";
  const observedAt = "2026-12-19T13:00:00.000Z";
  const digest = computeSandboxProvenanceDigest({
    releaseSha: sha, paymentReference: "pay_fixture123", attemptReference: "test", ledgerJournalId: "journal",
    currency: "ZAR", amount: "10.00", providerReference: "test", provider: "PAYSTACK", providerEnvironment: "SANDBOX",
    subjectType: "SANDBOX_ACCEPTANCE", subjectNamespace: "platform-sandbox-acceptance",
    paymentCreatedAt: observedAt, providerConfirmedAt: observedAt, deploymentId: "app",
  });
  const draft = { status: "DRAFT", authorId: "author", approverId: null, approvedAt: null,
    verificationMode: "SERVER_VERIFIED", provenanceDigest: createHash("sha256").update(sha + ":pay_fixture123:" + observedAt).digest("hex"),
    evidence: { kind: "SANDBOX", provider: "PAYSTACK", amount: "10.00", currency: "ZAR", observedAt,
      key: "payment_integration_acceptance", paymentReference: "pay_fixture123", releaseSha: sha } };
  const tables = ["LedgerJournal","LedgerEntry","LedgerAccount","PaystackSandboxVerification","PaymentReleaseProvenance","MarketplaceCart","SystemSetting"];
  const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async name =>
    [name, await computeDeterministicBoundedTableHashWithQuery(query, name, true)] as const)));
  try {
    await db.exec(`
      SET TIME ZONE 'UTC';
      CREATE TABLE "Wallet"(id text, "ownerType" text,"ownerId" text,currency text);
      INSERT INTO "Wallet" VALUES('w','PLATFORM','platform-sandbox-acceptance','ZAR');
      CREATE TABLE "LedgerAccount"(id text,"walletId" text,code text,purpose text,category text,currency text,status text,
        "currentBalance" numeric,"debitTotal" numeric,"creditTotal" numeric,"updatedAt" timestamp);
      INSERT INTO "LedgerAccount" VALUES
        ('a','w','PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR','CASH_CLEARING','ASSET','ZAR','ACTIVE',0,0,0,'2026-12-17'),
        ('b','w','PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR','HELD','LIABILITY','ZAR','ACTIVE',0,0,0,'2026-12-17');
      CREATE TABLE "SystemSetting"(id text,key text,value jsonb,"updatedAt" timestamp);
      INSERT INTO "SystemSetting" VALUES ('s','production_acceptance_live_paid_order_acceptance','{}','2026-12-17'),('p','other_policy','{}','2026-12-17');
      CREATE TABLE "MarketplaceCart"(id text,"ownerType" text,status text,"customerUserId" text,
        "convertedCheckoutId" text,"mergedIntoCartId" text,"appliedPromotionCodeId" text,version int,"createdAt" timestamp,"updatedAt" timestamp);
      CREATE TABLE "MarketplaceCartStoreGroup"("cartId" text);
      CREATE TABLE "MarketplaceCartLine"("cartId" text);
      CREATE TABLE "MarketplaceCartOperation"("cartId" text);
      INSERT INTO "MarketplaceCart" VALUES('old','GUEST','ACTIVE',NULL,NULL,NULL,NULL,1,'2026-12-17','2026-12-17');
      CREATE TABLE "LedgerEntry"(id text,"journalId" text,"accountId" text,amount numeric,direction text,"lineCode" text,"createdAt" timestamp);
      CREATE TABLE "LedgerJournal"(id text,type text,currency text,"totalDebits" numeric,"totalCredits" numeric,"reversalOfJournalId" text,metadata jsonb,"createdAt" timestamp);
      CREATE TABLE "PaystackSandboxVerification"(id text,reference text,"ledgerJournalId" text,"attemptReference" text,"providerReference" text,
        "releaseSha" text,"deploymentId" text,"createdAt" timestamp,"verifiedAt" timestamp,"actorUserId" text,status text,"providerDomain" text,
        "amountCents" int,currency text,"failureCode" text);
      CREATE TABLE "PaymentReleaseProvenance"(id text,"sandboxVerificationId" text,"ledgerJournalId" text,"paymentReference" text,
        "attemptId" text,"providerReference" text,"releaseSha" text,"deploymentId" text,"paymentCreatedAt" timestamp,
        "providerConfirmedAt" timestamp,"paymentId" text,"subjectType" text,"subjectNamespace" text,provider text,
        "providerEnvironment" text,amount numeric,currency text,"resultDigest" text,"createdAt" timestamp);`);
    const before = await snapshot();
    await db.exec(`
      INSERT INTO "MarketplaceCart" VALUES('new','GUEST','ACTIVE',NULL,NULL,NULL,NULL,1,'${observedAt}','${observedAt}');
      INSERT INTO "LedgerJournal" VALUES ('journal','EXTERNAL_PAYMENT_RECEIPT','ZAR',10,10,NULL,
        '{"sandboxAcceptance":true,"providerDomain":"test","paymentReference":"pay_fixture123","releaseSha":"${sha}"}','${observedAt}');
      INSERT INTO "LedgerEntry" VALUES
        ('1','journal','a',10,'DEBIT','SANDBOX_PAYSTACK_CASH_CLEARING','${observedAt}'),
        ('2','journal','b',10,'CREDIT','SANDBOX_PAYSTACK_FUNDS_HELD','${observedAt}');
      UPDATE "LedgerAccount" SET "currentBalance"=10,"debitTotal"=CASE WHEN id='a' THEN 10 ELSE 0 END,
        "creditTotal"=CASE WHEN id='b' THEN 10 ELSE 0 END,"updatedAt"='${observedAt}';
      UPDATE "SystemSetting" SET value='${JSON.stringify(draft)}',"updatedAt"='${observedAt}' WHERE id='s';
      INSERT INTO "PaystackSandboxVerification" VALUES('verification','pay_fixture123','journal','test','test','${sha}','app',
        '${observedAt}','${observedAt}','author','SUCCEEDED','test',1000,'ZAR',NULL);
      INSERT INTO "PaymentReleaseProvenance" VALUES('proof','verification','journal','pay_fixture123','test','test','${sha}','app',
        '${observedAt}','${observedAt}',NULL,'SANDBOX_ACCEPTANCE','platform-sandbox-acceptance','PAYSTACK','SANDBOX',10,'ZAR','${digest}','${observedAt}');`);
    async function assess(authorized = true, releaseSha = sha) {
      const after = await snapshot();
      const proof = await captureBoundedOperationalEvidence(query,tables,before,after,since,sha);
      return evaluateAuditComparison(before,after,{ releaseSha, boundedOperationalEvidence: proof, documentedOperationalChanges: tables,
        documentedChangesAuthorized: authorized, documentedChangeReference: "review-fixture", documentedChangeReason: "Independent fixture review" });
    }
    expect((await assess()).eligibleForParity).toBe(true);
    expect((await assess(false)).eligibleForParity).toBe(false);
    expect((await assess(true, "b".repeat(40))).eligibleForParity).toBe(false);
    for (const change of [
      `UPDATE "LedgerEntry" SET amount = 9 WHERE direction='CREDIT'`,
      `UPDATE "PaymentReleaseProvenance" SET "providerEnvironment"='PRODUCTION'`,
      `UPDATE "PaymentReleaseProvenance" SET "resultDigest"='wrong'`,
      `UPDATE "SystemSetting" SET "updatedAt"='${observedAt}' WHERE id='p'`,
      `UPDATE "LedgerAccount" SET "currentBalance"=12`,
      `UPDATE "MarketplaceCart" SET "customerUserId"='buyer' WHERE id='old'`,
      `INSERT INTO "MarketplaceCartLine" VALUES('new')`,
      `UPDATE "SystemSetting" SET value=jsonb_set(value,'{status}','"APPROVED"') WHERE id='s'`,
    ]) {
      await db.exec("BEGIN");
      try {
        await db.exec(change);
        expect((await assess()).eligibleForParity, change).toBe(false);
      } finally { await db.exec("ROLLBACK"); }
    }
  } finally { await db.close(); }
}, 30000);
