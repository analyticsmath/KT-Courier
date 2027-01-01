import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { reconcileCustomerCashback } from "./cashback.service";

export async function listCashbackCandidates(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Invalid cashback batch limit.");
  return prisma.$queryRaw<Array<{ paymentId: string; customerId: string }>>(Prisma.sql`
    WITH sources AS (
      SELECT p."id" AS "paymentId", u."id" AS "customerId",
        p."updatedAt" AS "paymentUpdatedAt", p."paidAt" AS "paidAt",
        GREATEST(p."updatedAt", COALESCE(o."updatedAt",mo."createdAt"),
          COALESCE((SELECT max(c."updatedAt") FROM "CashOnDelivery" c WHERE c."paymentId"=p."id"), p."updatedAt"),
          COALESCE((SELECT max(h."createdAt") FROM "MarketplaceStoreOrderHistory" h
            JOIN "MarketplaceStoreOrder" s ON s."id"=h."marketplaceStoreOrderId" WHERE s."marketplaceOrderId"=mo."id"), p."updatedAt"),
          COALESCE((SELECT max(d."updatedAt") FROM "PaymentDispute" d WHERE d."paymentId"=p."id"), p."updatedAt")) AS "lastChange",
        (CASE WHEN p."subjectType"='COURIER_ORDER' THEN o."status" IN ('DELIVERED','COMPLETED') AND NOT EXISTS (SELECT 1 FROM "CashOnDelivery" c WHERE c."orderId"=o."id" AND c."cashObligation">0 AND (c."status"<>'RECONCILED' OR c."cashReconciled"<>c."cashObligation"))
          ELSE mo."status"='CONFIRMED' AND (mo."cashRequired"=0 OR EXISTS (
            SELECT 1 FROM "MarketplaceStoreOrder" s
            JOIN "MarketplaceStoreOrderDeliveryBridge" b ON b."marketplaceStoreOrderId"=s."id"
            JOIN "CashOnDelivery" c ON c."orderId"=b."courierOrderId"
            WHERE s."marketplaceOrderId"=mo."id" AND c."paymentId"=p."id" AND NOT c."isQaAcceptance"
              AND c."status"='RECONCILED' AND c."cashReconciled"=mo."cashRequired"
              AND c."collectionJournalId" IS NOT NULL AND c."reconciliationJournalId" IS NOT NULL))
            AND EXISTS (SELECT 1 FROM "MarketplaceStoreOrder" s WHERE s."marketplaceOrderId"=mo."id")
            AND NOT EXISTS (SELECT 1 FROM "MarketplaceStoreOrder" s WHERE s."marketplaceOrderId"=mo."id"
              AND (s."status"<>'SETTLED' OR s."derivedStatus"<>'DELIVERED' OR s."operationalScope"<>'LIVE'
                OR s."financialResolutionStatus" NOT IN ('UNCHANGED','REFUND_COMPLETED'))) END) AS "fulfilled",
        (o."status"='CANCELLED' OR mo."status"='CANCELLED') AS "cancelled",
        u."status" AS "userStatus", e."paymentId" AS "evaluated", e."updatedAt" AS "evaluatedAt",
        e."issuedAmount", e."recoveredAmount", e."status" AS "evaluationStatus"
      FROM "Payment" p
      LEFT JOIN "Order" o ON o."id"=p."orderId"
      LEFT JOIN "MarketplaceOrder" mo ON mo."id"=p."marketplaceOrderId"
      LEFT JOIN "MarketplaceCheckout" mc ON mc."id"=p."marketplaceCheckoutId"
      JOIN "User" u ON u."id"=COALESCE(o."customerId",mo."customerUserId")
      LEFT JOIN "CustomerCashbackEvaluation" e ON e."paymentId"=p."id"
      JOIN "PaymentAttempt" pa ON pa."id"=p."successfulAttemptId" AND pa."providerEnvironment"='PRODUCTION'
      WHERE p."userId"=u."id" AND p."status"='SUCCEEDED' AND p."providerConfirmedAt" IS NOT NULL AND p."paidAt" IS NOT NULL
        AND p."successLedgerJournalId" IS NOT NULL AND p."successfulAttemptId" IS NOT NULL
        AND p."provider"='PAYSTACK' AND p."totalRefundReservedAmount"=0
        AND NOT EXISTS (SELECT 1 FROM "PaymentDispute" d WHERE d."paymentId"=p."id" AND d."status" NOT IN ('WON','LOST','CANCELLED'))
        AND (EXISTS (SELECT 1 FROM "PaymentWebhookEvent" w WHERE w."id"=p."successWebhookEventId" AND w."environment"='PRODUCTION') OR (p."successWebhookEventId" IS NULL AND p."reconciliationStatus"='RESOLVED' AND p."metadata"->>'verifiedVia'='PAYSTACK_VERIFY_API'))
        AND u."role"='CUSTOMER' AND NOT u."isQaAcceptance" AND NOT p."isQaAcceptance" AND p."qaAcceptanceRunId" IS NULL
        AND ((p."subjectType"='COURIER_ORDER' AND o."id" IS NOT NULL AND NOT o."isQaAcceptance" AND o."qaAcceptanceRunId" IS NULL)
          OR (p."subjectType"='MARKETPLACE_CHECKOUT' AND mo."id" IS NOT NULL AND NOT mo."isQaAcceptance" AND mo."qaAcceptanceRunId" IS NULL
            AND mc."id" IS NOT NULL AND NOT mc."isQaAcceptance" AND mc."qaAcceptanceRunId" IS NULL))
    )
    SELECT s."paymentId", s."customerId" FROM sources s
    WHERE (s."evaluated" IS NULL AND s."fulfilled" AND s."userStatus"='ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM "PaymentDispute" d WHERE d."paymentId"=s."paymentId" AND d."status"='LOST')
      AND EXISTS (SELECT 1 FROM "CustomerCashbackOffer" c WHERE c."status" IN ('ACTIVE','ENDED')
        AND c."approvedByUserId" IS NOT NULL AND (c."approvedByUserId"<>c."createdByUserId" OR c."ownerApproved" = TRUE)
        AND c."activatedAt"<=s."paidAt" AND c."startsAt"<=s."paidAt" AND c."endsAt">s."paidAt"
        AND (c."endedAt" IS NULL OR c."endedAt">s."paidAt")
        AND (cardinality(c."customerIds")=0 OR s."customerId"=ANY(c."customerIds"))))
      OR (s."evaluated" IS NOT NULL AND s."issuedAmount">s."recoveredAmount"
        AND (s."evaluationStatus"='RECOVERY_REQUIRED' OR s."lastChange">s."evaluatedAt" OR s."cancelled"))
    ORDER BY COALESCE(s."evaluatedAt",s."paidAt") ASC, s."paymentId" ASC LIMIT ${limit}
  `);
}

export async function runCashbackBatch({ mode, batchSize }: { mode: "DRY_RUN" | "APPLY"; batchSize: number }) {
  if (mode !== "DRY_RUN" && mode !== "APPLY") throw new Error("Invalid cashback execution mode.");
  const candidates = await listCashbackCandidates(batchSize);
  let awarded = 0, recovered = 0, skipped = 0, retry = 0;
  if (mode === "APPLY") {
    for (const row of candidates) {
      try {
        const result = await reconcileCustomerCashback(row.customerId, row.paymentId);
        if (result === "AWARDED") awarded++;
        else if (result === "RECOVERED") recovered++;
        else if (result === "RECOVERY_REQUIRED") retry++;
        else skipped++;
      } catch {
        retry++;
        // No customer details, amounts or provider payloads are logged.
        console.warn("[cashback] Verified source requires review.");
      }
    }
  }
  return { itemsExamined: candidates.length, itemsClaimed: mode === "APPLY" ? candidates.length : 0,
    itemsCompleted: awarded + recovered, itemsSkipped: mode === "APPLY" ? skipped : candidates.length,
    itemsRetried: retry, itemsReconciled: recovered,
    safeSummary: mode === "DRY_RUN" ? `Examined ${candidates.length} cashback candidates; no funds moved.` :
      `Cashback: ${awarded} awarded, ${recovered} recovered, ${skipped} unchanged, ${retry} require review.` };
}
