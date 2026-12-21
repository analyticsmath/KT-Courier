-- CreateEnum
CREATE TYPE "CustomerCashbackOfferStatus" AS ENUM ('DRAFT', 'APPROVED', 'ACTIVE', 'ENDED');

-- CreateEnum
CREATE TYPE "CustomerCashbackEvaluationStatus" AS ENUM ('NOT_ELIGIBLE', 'AWARDED', 'REDUCED', 'REVERSED', 'RECOVERY_REQUIRED');

-- CreateTable
CREATE TABLE "CustomerCashbackOffer" (
    "id" TEXT NOT NULL,
    "publicReference" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "mechanism" "PromotionDiscountMechanism" NOT NULL,
    "value" DECIMAL(18,2) NOT NULL,
    "minimumAmount" DECIMAL(18,2) NOT NULL,
    "maximumAmount" DECIMAL(18,2) NOT NULL,
    "approvedBudget" DECIMAL(18,2) NOT NULL,
    "perCustomerLimit" INTEGER NOT NULL,
    "customerIds" TEXT[],
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" "CustomerCashbackOfferStatus" NOT NULL DEFAULT 'DRAFT',
    "createdByUserId" TEXT NOT NULL,
    "approvedByUserId" TEXT,
    "approvedAt" TIMESTAMP(3),
    "activatedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerCashbackOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerCashbackEvaluation" (
    "paymentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "offerId" TEXT,
    "status" "CustomerCashbackEvaluationStatus" NOT NULL,
    "paymentReference" TEXT NOT NULL,
    "eligibleBasis" DECIMAL(18,2) NOT NULL,
    "issuedAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "recoveredAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "recoveryRequired" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "awardJournalId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerCashbackEvaluation_pkey" PRIMARY KEY ("paymentId")
);

-- CreateTable
CREATE TABLE "CustomerCashbackRecovery" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "journalId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerCashbackRecovery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CustomerCashbackOffer_publicReference_key" ON "CustomerCashbackOffer"("publicReference");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerCashbackOffer_operationId_key" ON "CustomerCashbackOffer"("operationId");

-- CreateIndex
CREATE INDEX "CustomerCashbackOffer_status_startsAt_endsAt_idx" ON "CustomerCashbackOffer"("status", "startsAt", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerCashbackEvaluation_awardJournalId_key" ON "CustomerCashbackEvaluation"("awardJournalId");

-- CreateIndex
CREATE INDEX "CustomerCashbackEvaluation_offerId_userId_idx" ON "CustomerCashbackEvaluation"("offerId", "userId");

-- CreateIndex
CREATE INDEX "CustomerCashbackEvaluation_status_updatedAt_idx" ON "CustomerCashbackEvaluation"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "CustomerCashbackEvaluation_userId_createdAt_idx" ON "CustomerCashbackEvaluation"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerCashbackRecovery_journalId_key" ON "CustomerCashbackRecovery"("journalId");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerCashbackRecovery_paymentId_revision_key" ON "CustomerCashbackRecovery"("paymentId", "revision");

-- AddForeignKey
ALTER TABLE "CustomerCashbackEvaluation" ADD CONSTRAINT "CustomerCashbackEvaluation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerCashbackEvaluation" ADD CONSTRAINT "CustomerCashbackEvaluation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerCashbackEvaluation" ADD CONSTRAINT "CustomerCashbackEvaluation_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "CustomerCashbackOffer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerCashbackRecovery" ADD CONSTRAINT "CustomerCashbackRecovery_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "CustomerCashbackEvaluation"("paymentId") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Keep malformed monetary policies and unapproved liability records out of the DB.
ALTER TABLE "CustomerCashbackOffer" ADD CONSTRAINT "CustomerCashbackOffer_valid_policy" CHECK (
  "value" > 0 AND ("mechanism" <> 'PERCENTAGE' OR "value" <= 100)
  AND "minimumAmount" >= 0 AND "maximumAmount" > 0 AND "approvedBudget" >= "maximumAmount"
  AND "perCustomerLimit" BETWEEN 1 AND 1000 AND "startsAt" < "endsAt"
  AND ("approvedByUserId" IS NULL OR "approvedByUserId" <> "createdByUserId")
  AND ("status" NOT IN ('APPROVED','ACTIVE') OR ("approvedByUserId" IS NOT NULL AND "approvedAt" IS NOT NULL))
  AND ("status" <> 'ACTIVE' OR "activatedAt" IS NOT NULL)
);
ALTER TABLE "CustomerCashbackEvaluation" ADD CONSTRAINT "CustomerCashbackEvaluation_financial_bounds" CHECK (
  "eligibleBasis" >= 0 AND "issuedAmount" >= 0 AND "recoveredAmount" >= 0
  AND "recoveredAmount" <= "issuedAmount" AND "recoveryRequired" >= 0
  AND "recoveryRequired" <= "issuedAmount" - "recoveredAmount"
  AND ("issuedAmount" = 0 OR ("awardJournalId" IS NOT NULL AND "offerId" IS NOT NULL))
);
ALTER TABLE "CustomerCashbackRecovery" ADD CONSTRAINT "CustomerCashbackRecovery_positive" CHECK ("amount" > 0 AND "revision" > 0);
