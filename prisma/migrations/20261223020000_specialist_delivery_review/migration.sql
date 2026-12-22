ALTER TABLE "ContactMessage"
  ADD COLUMN "specialistDelivery" JSONB,
  ADD COLUMN "specialistDecision" TEXT,
  ADD COLUMN "specialistReviewNote" TEXT,
  ADD COLUMN "specialistReviewedAt" TIMESTAMP(3),
  ADD COLUMN "specialistReviewedByUserId" TEXT,
  ADD COLUMN "specialistReviewVersion" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "ContactMessage_enquiryType_specialistDecision_idx" ON "ContactMessage" ("enquiryType", "specialistDecision");
ALTER TABLE "ContactMessage" ADD CONSTRAINT "ContactMessage_specialist_review_check" CHECK (
  ("enquiryType" <> 'specialist_delivery' AND "specialistDelivery" IS NULL AND "specialistDecision" IS NULL AND "specialistReviewVersion" = 0)
  OR ("enquiryType" = 'specialist_delivery' AND "specialistDelivery" IS NOT NULL AND (
    ("specialistDecision" IS NULL AND "specialistReviewVersion" = 0)
    OR ("specialistDecision" IS NOT NULL AND "specialistDecision" IN ('NEEDS_INFORMATION', 'CAPACITY_CONFIRMED', 'QUOTE_PREPARED', 'DECLINED')
      AND "specialistReviewVersion" > 0 AND "specialistReviewNote" IS NOT NULL
      AND "specialistReviewedAt" IS NOT NULL AND "specialistReviewedByUserId" IS NOT NULL)
  ))
);
