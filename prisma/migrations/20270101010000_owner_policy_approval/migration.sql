BEGIN;
ALTER TABLE "StoreCheckoutCertification" ADD COLUMN "ownerApproved" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "StoreCheckoutCertification_owner_approval_check"
  CHECK (NOT "ownerApproved" OR ("approvedByUserId" IS NOT NULL AND "approvedByUserId" = "preparedByUserId" AND "approvedAt" IS NOT NULL));
ALTER TABLE "CommissionPlan" ADD COLUMN "ownerApproved" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "CommissionPlan_owner_approval_check"
  CHECK (NOT "ownerApproved" OR ("scopeKey" NOT LIKE 'PROMOTER:%' AND "scopeKey" NOT LIKE 'QA:%' AND "approvedByUserId" IS NOT NULL AND "approvedByUserId" = "createdByUserId" AND "approvedAt" IS NOT NULL));
ALTER TABLE "DispatchAutomationPolicy" ADD COLUMN "ownerApproved" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "DispatchAutomationPolicy_owner_approval_check"
  CHECK (NOT "ownerApproved" OR ("approvedByUserId" IS NOT NULL AND "approvedByUserId" = "createdByUserId" AND "approvedAt" IS NOT NULL));
ALTER TABLE "CustomerCashbackOffer" ADD COLUMN "ownerApproved" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "CustomerCashbackOffer_owner_approval_check"
  CHECK (NOT "ownerApproved" OR ("approvedByUserId" IS NOT NULL AND "approvedByUserId" = "createdByUserId" AND "approvedAt" IS NOT NULL));
ALTER TABLE "DispatchAutomationPolicy" DROP CONSTRAINT "DispatchAutomationPolicy_maker_checker_check";
ALTER TABLE "DispatchAutomationPolicy" ADD CONSTRAINT "DispatchAutomationPolicy_maker_checker_check"
  CHECK ("approvedByUserId" IS NULL OR "approvedByUserId" <> "createdByUserId" OR "ownerApproved");

ALTER TABLE "CustomerCashbackOffer" DROP CONSTRAINT "CustomerCashbackOffer_valid_policy";
ALTER TABLE "CustomerCashbackOffer" ADD CONSTRAINT "CustomerCashbackOffer_valid_policy" CHECK (
  "value" > 0 AND ("mechanism" <> 'PERCENTAGE' OR "value" <= 100)
  AND "minimumAmount" >= 0 AND "maximumAmount" > 0 AND "approvedBudget" >= "maximumAmount"
  AND "perCustomerLimit" BETWEEN 1 AND 1000 AND "startsAt" < "endsAt"
  AND ("approvedByUserId" IS NULL OR "approvedByUserId" <> "createdByUserId" OR "ownerApproved")
  AND ("status" NOT IN ('APPROVED','ACTIVE') OR ("approvedByUserId" IS NOT NULL AND "approvedAt" IS NOT NULL))
  AND ("status" <> 'ACTIVE' OR "activatedAt" IS NOT NULL)
);

-- Check the actor when signing. Later role changes do not rewrite prior decisions.
CREATE FUNCTION "verifyOwnerApproval"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."ownerApproved" AND NOT EXISTS (
    SELECT 1 FROM "User" WHERE id = NEW."approvedByUserId" AND role = 'SUPER_ADMIN' AND status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'Owner approval requires an active Super Admin' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreCheckoutCertification_verify_owner" BEFORE INSERT OR UPDATE OF "ownerApproved", "approvedByUserId", "approvedAt"
  ON "StoreCheckoutCertification" FOR EACH ROW EXECUTE FUNCTION "verifyOwnerApproval"();
CREATE TRIGGER "CommissionPlan_verify_owner" BEFORE INSERT OR UPDATE OF "ownerApproved", "approvedByUserId", "approvedAt"
  ON "CommissionPlan" FOR EACH ROW EXECUTE FUNCTION "verifyOwnerApproval"();
CREATE TRIGGER "DispatchAutomationPolicy_verify_owner" BEFORE INSERT OR UPDATE OF "ownerApproved", "approvedByUserId", "approvedAt"
  ON "DispatchAutomationPolicy" FOR EACH ROW EXECUTE FUNCTION "verifyOwnerApproval"();
CREATE TRIGGER "CustomerCashbackOffer_verify_owner" BEFORE INSERT OR UPDATE OF "ownerApproved", "approvedByUserId", "approvedAt"
  ON "CustomerCashbackOffer" FOR EACH ROW EXECUTE FUNCTION "verifyOwnerApproval"();
ALTER TABLE "PromotionCampaignVersion" ADD COLUMN "ownerApproved" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT "PromotionCampaignVersion_owner_approval_check"
  CHECK (NOT "ownerApproved" OR ("approvedByUserId" IS NOT NULL AND ("approvedByUserId" = "submittedByUserId") IS TRUE AND "approvedAt" IS NOT NULL));
CREATE TRIGGER "PromotionCampaignVersion_verify_owner" BEFORE INSERT OR UPDATE OF "ownerApproved", "approvedByUserId", "approvedAt"
  ON "PromotionCampaignVersion" FOR EACH ROW EXECUTE FUNCTION "verifyOwnerApproval"();
COMMIT;
