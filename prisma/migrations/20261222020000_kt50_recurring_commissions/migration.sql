BEGIN;
ALTER TABLE "PromoterEarning" ADD CONSTRAINT "PromoterEarning_source_shape_v2_check" CHECK (
  ("rewardKind" = 'DIRECT' AND "qualificationId" IS NOT NULL AND "supplementalQualificationId" IS NULL AND "rewardKey" IS NULL AND "rewardEvidence" IS NULL)
  OR
  ("rewardKind" IN ('TEAM', 'TRANSACTION_BONUS', 'MONTHLY_BONUS', 'DELIVERY_COMMISSION', 'CUSTOMER_SPENDING_COMMISSION') AND "qualificationId" IS NULL AND "supplementalQualificationId" IS NOT NULL AND "rewardKey" IS NOT NULL AND "rewardEvidence" IS NOT NULL AND "commissionAccrualId" IS NULL AND "fundingLedgerJournalId" IS NOT NULL)
);
ALTER TABLE "PromoterEarning" DROP CONSTRAINT "PromoterEarning_source_shape_check";
COMMIT;
