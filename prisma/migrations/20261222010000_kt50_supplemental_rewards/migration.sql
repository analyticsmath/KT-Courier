-- Preserve existing one-per-acquisition direct rewards and ledger references.
ALTER TABLE "PromoterEarning" ALTER COLUMN "qualificationId" DROP NOT NULL,
  ADD COLUMN "supplementalQualificationId" TEXT,
  ADD COLUMN "rewardKind" TEXT NOT NULL DEFAULT 'DIRECT',
  ADD COLUMN "rewardKey" TEXT,
  ADD COLUMN "rewardEvidence" JSONB;
ALTER TABLE "PromoterEarning" ADD CONSTRAINT "PromoterEarning_supplementalQualificationId_fkey"
  FOREIGN KEY ("supplementalQualificationId") REFERENCES "PromoterQualification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "PromoterEarning_rewardKey_key" ON "PromoterEarning"("rewardKey");
CREATE INDEX "PromoterEarning_supplementalQualificationId_idx" ON "PromoterEarning"("supplementalQualificationId");
ALTER TABLE "PromoterEarning" ADD CONSTRAINT "PromoterEarning_source_shape_check" CHECK (
  ("rewardKind" = 'DIRECT' AND "qualificationId" IS NOT NULL AND "supplementalQualificationId" IS NULL AND "rewardKey" IS NULL AND "rewardEvidence" IS NULL)
  OR
  ("rewardKind" IN ('TEAM', 'TRANSACTION_BONUS', 'MONTHLY_BONUS') AND "qualificationId" IS NULL AND "supplementalQualificationId" IS NOT NULL AND "rewardKey" IS NOT NULL AND "rewardEvidence" IS NOT NULL AND "commissionAccrualId" IS NULL AND "fundingLedgerJournalId" IS NOT NULL)
);

-- A monthly reward may be financed by several proven qualifying sales.
ALTER TABLE "PromoterRevenueFunding" ADD COLUMN "sourceQualificationId" TEXT;
ALTER TABLE "PromoterRevenueFunding" ADD CONSTRAINT "PromoterRevenueFunding_sourceQualificationId_fkey"
  FOREIGN KEY ("sourceQualificationId") REFERENCES "PromoterQualification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "PromoterRevenueFunding_sourceQualificationId_idx" ON "PromoterRevenueFunding"("sourceQualificationId");
