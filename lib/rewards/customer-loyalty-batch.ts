import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { reconcileCompletedParcelLoyalty } from "@/lib/rewards/customer-parcel-loyalty.service";

/**
 * Bounded commercial loyalty reconciliation, including the production worker.
 * QA-isolated sources are not commercial loyalty liabilities. The transaction
 * service independently enforces the same isolation boundary for direct calls.
 * No client may supply an eligible paid amount or trigger a wallet credit.
 */
export async function runCustomerParcelLoyaltyBatch(input: {
  mode: "DRY_RUN" | "APPLY";
  batchSize: number;
}) {
  if (!Number.isSafeInteger(input.batchSize) || input.batchSize < 1 || input.batchSize > 200) {
    throw new Error("Invalid loyalty reconciliation batch size.");
  }
  if (input.mode !== "DRY_RUN" && input.mode !== "APPLY") {
    throw new Error("Invalid loyalty reconciliation execution mode.");
  }

  // Includes newly completed parcels/marketplace orders and prior earnings with updated refund
  // or delivery state; ensures cancelled orders reverse earned points.
  const marketplaceFulfilled = Prisma.sql`(
    mo."status" = 'CONFIRMED' AND (mo."cashRequired" = 0 OR EXISTS (
      SELECT 1 FROM "MarketplaceStoreOrder" s
      JOIN "MarketplaceStoreOrderDeliveryBridge" b ON b."marketplaceStoreOrderId" = s."id"
      JOIN "CashOnDelivery" c ON c."orderId" = b."courierOrderId"
      WHERE s."marketplaceOrderId" = mo."id" AND c."paymentId" = p."id" AND NOT c."isQaAcceptance"
        AND c."status" = 'RECONCILED' AND c."cashReconciled" = mo."cashRequired"
        AND c."collectionJournalId" IS NOT NULL AND c."reconciliationJournalId" IS NOT NULL))
    AND EXISTS (SELECT 1 FROM "MarketplaceStoreOrder" s WHERE s."marketplaceOrderId" = mo."id")
    AND NOT EXISTS (SELECT 1 FROM "MarketplaceStoreOrder" s WHERE s."marketplaceOrderId" = mo."id"
      AND (s."operationalScope" <> 'LIVE' OR s."status" <> 'SETTLED' OR s."derivedStatus" <> 'DELIVERED'
        OR s."financialResolutionStatus" NOT IN ('UNCHANGED', 'REFUND_COMPLETED')))
  )`;
  const candidates = await prisma.$queryRaw<Array<{ paymentId: string; customerUserId: string }>>(Prisma.sql`
    WITH candidates AS (
      SELECT p."id" AS "paymentId", o."customerId" AS "customerUserId", p."createdAt" AS "createdAt"
      FROM "Payment" p
      JOIN "Order" o ON o."id" = p."orderId"
      JOIN "User" u ON u."id" = o."customerId"
      LEFT JOIN "CustomerLoyaltyEarning" earning ON earning."paymentId" = p."id"
      LEFT JOIN "CashOnDelivery" cash ON cash."orderId" = o."id"
      WHERE p."subjectType" = 'COURIER_ORDER'
        AND NOT p."isQaAcceptance" AND p."qaAcceptanceRunId" IS NULL
        AND NOT o."isQaAcceptance" AND o."qaAcceptanceRunId" IS NULL
        AND NOT u."isQaAcceptance"
        AND p."status" = 'SUCCEEDED'
        AND p."successLedgerJournalId" IS NOT NULL
        AND ((p."providerConfirmedAt" IS NOT NULL
        AND (p."successWebhookEventId" IS NOT NULL OR
          (p."provider" = 'PAYSTACK' AND p."reconciliationStatus" = 'RESOLVED'
           AND p."metadata"->>'verifiedVia' = 'PAYSTACK_VERIFY_API'
           AND EXISTS (SELECT 1 FROM "PaymentStatusHistory" h
             WHERE h."paymentId" = p."id" AND h."attemptId" = p."successfulAttemptId"
               AND h."reasonCode" = 'PAYSTACK_VERIFY_API_CONFIRMED' AND h."toStatus" = 'SUCCEEDED')))
        AND p."successfulAttemptId" IS NOT NULL)
          OR (p."provider" = 'MANUAL' AND p."metadata"->>'walletSettled' = 'true'
            AND (cash."cashObligation" > 0 OR earning."paymentId" IS NOT NULL)))
        AND u."role" = 'CUSTOMER' AND u."status" = 'ACTIVE'
        AND (
          (earning."paymentId" IS NULL AND o."status" IN ('DELIVERED', 'COMPLETED')
            AND (cash."id" IS NULL OR cash."cashObligation" = 0 OR (cash."status" = 'RECONCILED' AND NOT cash."isQaAcceptance"
              AND cash."cashReconciled" = cash."cashObligation" AND cash."collectionJournalId" IS NOT NULL AND cash."reconciliationJournalId" IS NOT NULL)))
          OR
          (earning."paymentId" IS NOT NULL AND
            (p."updatedAt" > earning."updatedAt" OR o."updatedAt" > earning."updatedAt" OR cash."updatedAt" > earning."updatedAt"))
        )
      UNION ALL
      SELECT p."id" AS "paymentId", mo."customerUserId" AS "customerUserId", p."createdAt" AS "createdAt"
      FROM "Payment" p
      JOIN "MarketplaceOrder" mo ON mo."id" = p."marketplaceOrderId"
      JOIN "User" u ON u."id" = mo."customerUserId"
      LEFT JOIN "CustomerLoyaltyEarning" earning ON earning."paymentId" = p."id"
      WHERE p."subjectType" = 'MARKETPLACE_CHECKOUT'
        AND NOT p."isQaAcceptance" AND p."qaAcceptanceRunId" IS NULL
        AND NOT mo."isQaAcceptance" AND mo."qaAcceptanceRunId" IS NULL
        AND NOT u."isQaAcceptance"
        AND NOT EXISTS (
          SELECT 1 FROM "MarketplaceCheckout" mc
          WHERE mc."id" = p."marketplaceCheckoutId"
            AND (mc."isQaAcceptance" OR mc."qaAcceptanceRunId" IS NOT NULL)
        )
        AND p."status" = 'SUCCEEDED'
        AND p."successLedgerJournalId" IS NOT NULL
        AND ((p."providerConfirmedAt" IS NOT NULL
        AND (p."successWebhookEventId" IS NOT NULL OR
          (p."provider" = 'PAYSTACK' AND p."reconciliationStatus" = 'RESOLVED'
           AND p."metadata"->>'verifiedVia' = 'PAYSTACK_VERIFY_API'
           AND EXISTS (SELECT 1 FROM "PaymentStatusHistory" h
             WHERE h."paymentId" = p."id" AND h."attemptId" = p."successfulAttemptId"
               AND h."reasonCode" = 'PAYSTACK_VERIFY_API_CONFIRMED' AND h."toStatus" = 'SUCCEEDED')))
        AND p."successfulAttemptId" IS NOT NULL)
          OR (p."provider" = 'MANUAL' AND p."metadata"->>'walletSettled' = 'true'
            AND (mo."cashRequired" > 0 OR earning."paymentId" IS NOT NULL)))
        AND u."role" = 'CUSTOMER' AND u."status" = 'ACTIVE'
        AND (
          (earning."paymentId" IS NULL AND ${marketplaceFulfilled})
          OR
          (earning."paymentId" IS NOT NULL AND
            (p."updatedAt" > earning."updatedAt" OR mo."createdAt" > earning."updatedAt"
              OR (earning."recognizedPoints" > 0 AND NOT ${marketplaceFulfilled})
              OR EXISTS (SELECT 1 FROM "MarketplaceStoreOrder" s
                JOIN "MarketplaceStoreOrderDeliveryBridge" b ON b."marketplaceStoreOrderId" = s."id"
                JOIN "CashOnDelivery" c ON c."orderId" = b."courierOrderId"
                WHERE s."marketplaceOrderId" = mo."id" AND c."updatedAt" > earning."updatedAt")
              OR EXISTS (SELECT 1 FROM "MarketplaceStoreOrder" s
                JOIN "MarketplaceStoreOrderHistory" h ON h."marketplaceStoreOrderId" = s."id"
                WHERE s."marketplaceOrderId" = mo."id" AND h."createdAt" > earning."updatedAt")))
        )
    )
    SELECT "paymentId", "customerUserId"
    FROM candidates
    ORDER BY "createdAt" DESC, "paymentId" DESC
    LIMIT ${input.batchSize}
  `);

  if (input.mode === "DRY_RUN") {
    return {
      itemsExamined: candidates.length,
      itemsClaimed: 0,
      itemsCompleted: 0,
      itemsSkipped: candidates.length,
      itemsRetried: 0,
      itemsReconciled: 0,
      safeSummary: `Examined ${candidates.length} potentially eligible parcel loyalty sources; no changes made.`,
    };
  }

  let completed = 0;
  let skipped = 0;
  let failed = 0;
  let reversed = 0;
  const failureCounts = new Map<string, number>();
  for (const candidate of candidates) {
    try {
      const result = await reconcileCompletedParcelLoyalty(candidate.customerUserId, candidate.paymentId);
      if (result.status === "AWARDED") completed++;
      else if (result.status === "REVERSED") {
        reversed++;
        completed++;
      } else skipped++;
    } catch (error) {
      failed++; // Quarantine raw error details from user-visible surfaces; log non-PII diagnostics for operator triage.
      const code = classifyLoyaltyReconciliationFailure(error);
      failureCounts.set(code, (failureCounts.get(code) ?? 0) + 1);
      console.error("[reconcile-customer-parcel-loyalty] candidate requires investigation", {
        paymentId: candidate.paymentId,
        code,
      });
    }
  }
  const codeSummary = failureCounts.size > 0
    ? ` Failure codes: ${[...failureCounts.entries()].map(([code, count]) => `${code}=${count}`).join(", ")}.`
    : "";
  return {
    itemsExamined: candidates.length,
    itemsClaimed: candidates.length,
    itemsCompleted: completed,
    itemsSkipped: skipped,
    itemsRetried: failed,
    itemsReconciled: reversed,
    safeSummary: `Parcel loyalty: ${completed} adjusted (${reversed} reversed), ${skipped} unchanged, ${failed} require investigation.${codeSummary} No wallet funds transferred.`,
  };
}

function classifyLoyaltyReconciliationFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/parcel tax snapshot is missing/i.test(message)) return "MISSING_PARCEL_TAX_SNAPSHOT";
  if (/marketplace.*tax/i.test(message)) return "MISSING_MARKETPLACE_TAX_SNAPSHOT";
  if (/canonical|webhook|ledger|verification evidence|external funding/i.test(message)) return "UNVERIFIED_EXTERNAL_PAYMENT_EVIDENCE";
  if (/setting|policy|whole number|decimal notation|exceeds its approved range/i.test(message)) return "INVALID_LOYALTY_POLICY_CONFIGURATION";
  if (/active customer|ownership|mismatch/i.test(message)) return "CUSTOMER_OR_PAYMENT_MISMATCH";
  if (/coherent|balance|exceed verified|outside the supported/i.test(message)) return "LOYALTY_LEDGER_INVARIANT";
  if (/P2034|deadlock|serialization|timeout|connection/i.test(message)) return "TRANSIENT_DATABASE_RETRY";
  return "UNCLASSIFIED_RECONCILIATION_ERROR";
}
