import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
// Verify API recovery is authoritative without inventing a webhook. Require
// the attempt, receipt and provider history to bind the same independently
// verified transaction; a metadata marker alone is never sufficient.
const recoveredPaymentProof = `(
  p."provider"::text = 'PAYSTACK' AND p."successWebhookEventId" IS NULL
  AND p."metadata"->>'verifiedVia' = 'PAYSTACK_VERIFY_API'
  AND p."providerConfirmedAt" IS NOT NULL AND p."paidAt" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "PaymentAttempt" a
    JOIN "LedgerJournal" j ON j."id" = p."successLedgerJournalId"
    JOIN "PaymentStatusHistory" h ON h."paymentId" = p."id" AND h."attemptId" = a."id"
    WHERE a."id" = p."successfulAttemptId" AND a."paymentId" = p."id"
      AND a."provider" = p."provider" AND a."status"::text = 'SUCCEEDED'
      AND a."amount" = p."amount" AND a."currency" = p."currency"
      AND a."providerStatusCode" = 'success' AND a."providerConfirmedAt" IS NOT NULL
      AND a."completedAt" IS NOT NULL AND a."merchantReference" IS NOT NULL
      AND a."providerReference" IS NOT NULL
      AND ((NOT p."isQaAcceptance" AND p."qaAcceptanceRunId" IS NULL AND a."providerEnvironment"::text = 'PRODUCTION')
        OR (p."isQaAcceptance" AND p."qaAcceptanceRunId" IS NOT NULL AND a."providerEnvironment"::text = 'SANDBOX'))
      AND h."reasonCode" = 'PAYSTACK_VERIFY_API_CONFIRMED'
      AND h."actorType"::text = 'PROVIDER' AND h."toStatus"::text = 'SUCCEEDED'
      AND (SELECT COUNT(*) FROM "PaymentStatusHistory" confirmation
        WHERE confirmation."paymentId" = p."id"
          AND confirmation."reasonCode" = 'PAYSTACK_VERIFY_API_CONFIRMED'
          AND confirmation."actorType"::text = 'PROVIDER'
          AND confirmation."toStatus"::text = 'SUCCEEDED') = 1
      AND h."metadata"->>'providerPaymentId' ~ '^[1-9][0-9]*$'
      AND a."providerReference" IN (h."metadata"->>'providerPaymentId', a."merchantReference")
      AND h."metadata"->>'ledgerJournalReference' = j."reference"
      AND j."type"::text = 'EXTERNAL_PAYMENT_RECEIPT' AND j."currency" = p."currency"
      AND j."reversalOfJournalId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "LedgerJournal" reversal WHERE reversal."reversalOfJournalId" = j."id")
      AND j."totalDebits" = p."amount" AND j."totalCredits" = p."amount"
      AND j."correlationId" = p."paymentNumber"
      AND j."sourceReference" = UPPER('paystack:payment:' || p."paymentNumber" || ':complete')
      AND j."metadata"->>'provider' = 'PAYSTACK'
      AND j."metadata"->>'providerPaymentId' = h."metadata"->>'providerPaymentId'
      AND j."metadata"->>'paymentReference' = p."paymentNumber"
      AND j."metadata"->>'attemptReference' = COALESCE(a."publicReference", 'attempt-' || a."attemptNumber")
      AND j."metadata"->>'webhookEventReference' = 'verify:' || a."merchantReference"
  )
)`;
const checks = [
  ["event fingerprints are unique", `SELECT COUNT(*)::int AS count FROM (SELECT "eventFingerprint" FROM "PaymentWebhookEvent" GROUP BY "eventFingerprint" HAVING COUNT(*) > 1) d`],
  ["applied payment-receipt events have payment and attempt", `SELECT COUNT(*)::int AS count FROM "PaymentWebhookEvent" WHERE "itnProcessingStatus"::text = 'APPLIED' AND "normalizedStatus"::text = 'COMPLETE' AND ("paymentId" IS NULL OR "attemptId" IS NULL)`],
  ["legacy compatibility fields remain null", `SELECT COUNT(*)::int AS count FROM "PaymentWebhookEvent" WHERE "providerEventId" IS NOT NULL OR "eventType" IS NOT NULL OR "processingStatus" IS NOT NULL OR "signatureValid" IS NOT NULL OR "payload" IS NOT NULL OR "errorMessage" IS NOT NULL OR "processedAt" IS NOT NULL`],
  ["successful external payments have verified webhook or Verify API evidence", `SELECT COUNT(*)::int AS count FROM "Payment" p WHERE p."status"::text = 'SUCCEEDED' AND p."provider"::text IS DISTINCT FROM 'MANUAL' AND NOT (EXISTS (SELECT 1 FROM "PaymentWebhookEvent" e WHERE e."id" = p."successWebhookEventId" AND e."paymentId" = p."id" AND e."attemptId" = p."successfulAttemptId" AND e."provider" = p."provider" AND e."itnProcessingStatus"::text = 'APPLIED' AND e."normalizedStatus"::text = 'COMPLETE' AND e."signatureVerified" AND e."merchantVerified" AND e."amountVerified" AND e."providerDataVerified") OR COALESCE(${recoveredPaymentProof}, false))`],
  ["successful payments have one receipt journal", `SELECT COUNT(*)::int AS count FROM "Payment" p LEFT JOIN "LedgerJournal" j ON j."id" = p."successLedgerJournalId" WHERE p."status"::text = 'SUCCEEDED' AND (j."id" IS NULL OR (p."provider"::text IS DISTINCT FROM 'MANUAL' AND j."type"::text <> 'EXTERNAL_PAYMENT_RECEIPT') OR (p."provider"::text = 'MANUAL' AND j."type"::text <> 'ACCOUNT_TRANSFER'))`],
  ["journal amount equals payment amount", `SELECT COUNT(*)::int AS count FROM "Payment" p JOIN "LedgerJournal" j ON j."id" = p."successLedgerJournalId" WHERE j."totalDebits" <> p."amount" OR j."totalCredits" <> p."amount"`],
  ["receipt journals are ZAR", `SELECT COUNT(*)::int AS count FROM "LedgerJournal" WHERE "type"::text = 'EXTERNAL_PAYMENT_RECEIPT' AND "currency"::text <> 'ZAR'`],
  ["receipt journals debit cash clearing", `SELECT COUNT(*)::int AS count FROM "LedgerJournal" j WHERE j."type"::text = 'EXTERNAL_PAYMENT_RECEIPT' AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" e JOIN "LedgerAccount" a ON a."id" = e."accountId" WHERE e."journalId" = j."id" AND e."direction"::text = 'DEBIT' AND a."purpose"::text = 'CASH_CLEARING' AND a."category"::text = 'ASSET')`],
  ["receipt journals credit held liability", `SELECT COUNT(*)::int AS count FROM "LedgerJournal" j WHERE j."type"::text = 'EXTERNAL_PAYMENT_RECEIPT' AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" e JOIN "LedgerAccount" a ON a."id" = e."accountId" WHERE e."journalId" = j."id" AND e."direction"::text = 'CREDIT' AND a."purpose"::text = 'HELD' AND a."category"::text = 'LIABILITY')`],
  ["receipt journals balance", `SELECT COUNT(*)::int AS count FROM "LedgerJournal" WHERE "type"::text = 'EXTERNAL_PAYMENT_RECEIPT' AND "totalDebits" <> "totalCredits"`],
  ["same payment has no second receipt journal", `SELECT COUNT(*)::int AS count FROM (SELECT p."id" FROM "Payment" p JOIN "LedgerJournal" j ON j."correlationId" = p."paymentNumber" WHERE j."type"::text = 'EXTERNAL_PAYMENT_RECEIPT' GROUP BY p."id" HAVING COUNT(*) > 1) d`],
  ["webhook-confirmed payments have one immutable verified-payment event", `SELECT COUNT(*)::int AS count FROM "Payment" p LEFT JOIN "PaymentVerifiedEventIntent" i ON i."paymentId" = p."id" WHERE p."status"::text = 'SUCCEEDED' AND p."provider"::text IS DISTINCT FROM 'MANUAL' AND p."successWebhookEventId" IS NOT NULL AND (i."id" IS NULL OR i."successfulAttemptId" <> p."successfulAttemptId" OR i."webhookEventId" <> p."successWebhookEventId" OR i."amount" <> p."amount" OR i."currency" <> p."currency")`],
  ["verified-payment events remain derived from applied provider evidence", `SELECT COUNT(*)::int AS count FROM "PaymentVerifiedEventIntent" i LEFT JOIN "PaymentWebhookEvent" e ON e."id" = i."webhookEventId" WHERE e."id" IS NULL OR e."itnProcessingStatus"::text <> 'APPLIED' OR e."normalizedStatus"::text <> 'COMPLETE' OR NOT e."providerDataVerified"`],
  ["provider payment IDs are coherent", `SELECT COUNT(*)::int AS count FROM "PaymentWebhookEvent" e JOIN "PaymentAttempt" a ON a."id" = e."attemptId" WHERE e."providerDataVerified" AND a."providerReference" IS NOT NULL AND e."providerPaymentId" IS DISTINCT FROM a."providerReference" AND NOT (e."provider"::text = 'PAYSTACK' AND a."providerReference" = e."merchantReference") AND e."itnProcessingStatus"::text NOT IN ('RECONCILIATION_REQUIRED','REJECTED')`],
  ["event payment/attempt relations are coherent", `SELECT COUNT(*)::int AS count FROM "PaymentWebhookEvent" e JOIN "PaymentAttempt" a ON a."id" = e."attemptId" WHERE e."paymentId" IS DISTINCT FROM a."paymentId" OR e."merchantReference" IS DISTINCT FROM a."merchantReference" OR e."provider" IS DISTINCT FROM a."provider"`],
  ["FAILED or PENDING events post no journals", `SELECT COUNT(*)::int AS count FROM "PaymentWebhookEvent" WHERE "normalizedStatus"::text IN ('FAILED','PENDING') AND "ledgerJournalId" IS NOT NULL`],
  ["stale ignored events preserve success", `SELECT COUNT(*)::int AS count FROM "PaymentWebhookEvent" e LEFT JOIN "Payment" p ON p."id" = e."paymentId" WHERE e."itnProcessingStatus"::text = 'IGNORED_STALE' AND (e."normalizedStatus"::text <> 'PENDING' OR p."status"::text <> 'SUCCEEDED' OR e."ledgerJournalId" IS NOT NULL)`],
  ["successful event/journal links are canonical", `SELECT COUNT(*)::int AS count FROM "Payment" p JOIN "PaymentWebhookEvent" e ON e."id" = p."successWebhookEventId" WHERE e."ledgerJournalId" IS DISTINCT FROM p."successLedgerJournalId" OR e."attemptId" IS DISTINCT FROM p."successfulAttemptId"`],
  ["reconciliation case keys are unique", `SELECT COUNT(*)::int AS count FROM (SELECT "caseKey" FROM "PaymentReconciliationCase" GROUP BY "caseKey" HAVING COUNT(*) > 1) d`],
  ["reconciliation status/timestamps are coherent", `SELECT COUNT(*)::int AS count FROM "PaymentReconciliationCase" WHERE ("status"::text IN ('RESOLVED','CLOSED') AND ("resolvedAt" IS NULL OR "resolutionCode" IS NULL)) OR ("status"::text IN ('OPEN','MONITORING') AND ("resolvedAt" IS NOT NULL OR "resolutionCode" IS NOT NULL)) OR "observationCount" < 1`],
  ["gross receipt journals do not include provider fee postings", `SELECT COUNT(*)::int AS count FROM "LedgerJournal" WHERE "type"::text = 'EXTERNAL_PAYMENT_RECEIPT' AND (COALESCE("memo", '') ~* 'fee expense' OR COALESCE("metadata"::text, '') ~* 'amount_fee|amount_net')`],
];

async function main() {
  const failures = [];
  for (const [name, sql] of checks) {
    const rows = await prisma.$queryRawUnsafe(sql);
    const count = Number(rows[0]?.count ?? 0);
    console.log(`${count ? "FAIL" : "PASS"}: ${name}${count ? ` (${count})` : ""}`);
    if (count) failures.push(name);
  }
  const eventRows = await prisma.$queryRawUnsafe(`SELECT CONCAT_WS(' ', COALESCE("safePayloadSnapshot"::text, ''), COALESCE("rejectionCode", ''), COALESCE("reconciliationReason"::text, '')) AS data FROM "PaymentWebhookEvent"`);
  const forbidden = /(passphrase|merchant[_-]?key|signature(base)?|raw(body|payload)|authorization|cookie|email_address|name_first|name_last)/i;
  if (eventRows.some((row) => forbidden.test(row.data))) failures.push("webhook persistence contains prohibited material");

  const routeSource = await readFile(new URL("../app/api/payments/payfast/itn/route.ts", import.meta.url), "utf8");
  const applicationSource = await readFile(new URL("../lib/services/paystack-webhook-application.service.ts", import.meta.url), "utf8");
  const verificationSource = await readFile(new URL("../lib/services/paystack-verify-recovery.service.ts", import.meta.url), "utf8");
  const confirmationQuerySource = await readFile(new URL("../lib/services/payment-confirmation-query.service.ts", import.meta.url), "utf8");
  const confirmationDtoSource = await readFile(new URL("../lib/dto/payment-confirmation.dto.ts", import.meta.url), "utf8");
  const compatibilityField = /legacy(?:ProviderEventId|EventType|ProcessingStatus|SignatureValid|Payload|ErrorMessage|ProcessedAt)/;
  const sourceChecks = [
    ["ITN route has no redirect", /redirect\s*\(/.test(routeSource)],
    ["ITN route has no browser-session authority", /getCurrentUser|requireAuth|requireOrigin/.test(routeSource)],
    ["retired ITN route cannot process provider payments", /verifyPayfast|applyPayfast|ingestPaystack|fetch\s*\(/.test(routeSource)],
    ["runtime writes no legacy compatibility fields", compatibilityField.test(applicationSource) || compatibilityField.test(verificationSource)],
    ["verification reads no legacy compatibility fields", compatibilityField.test(verificationSource)],
    ["payment confirmation DTO exposes no legacy compatibility fields", compatibilityField.test(confirmationDtoSource) || compatibilityField.test(confirmationQuerySource)],
    ["raw provider body is not stored as a snapshot", /(?:safePayloadSnapshot|payload)\s*:\s*(?:input\.)?(?:rawBody|rawPayload|bodyBytes|bodyText|exactFormBody)\b/.test(applicationSource)],
  ];
  for (const [name, failed] of sourceChecks) { console.log(`${failed ? "FAIL" : "PASS"}: ${name}`); if (failed) failures.push(name); }
  if (failures.length) throw new Error(`Payment confirmation invariant verification failed: ${failures.join("; ")}.`);
  console.log("Payment confirmation invariant verification passed.");
}

try { await main(); } catch (error) { console.error(error instanceof Error ? error.message : "Payment confirmation invariant verification failed."); process.exitCode = 1; }
finally { await prisma.$disconnect(); }
