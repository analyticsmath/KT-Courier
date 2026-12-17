ALTER TABLE "PromoterEarning" ADD COLUMN "fundingLedgerJournalId" TEXT, ADD COLUMN "releaseLedgerJournalId" TEXT, ADD COLUMN "reversalLedgerJournalId" TEXT;
CREATE UNIQUE INDEX "PromoterEarning_fundingLedgerJournalId_key" ON "PromoterEarning"("fundingLedgerJournalId");
CREATE UNIQUE INDEX "PromoterEarning_releaseLedgerJournalId_key" ON "PromoterEarning"("releaseLedgerJournalId");
CREATE UNIQUE INDEX "PromoterEarning_reversalLedgerJournalId_key" ON "PromoterEarning"("reversalLedgerJournalId");
CREATE TABLE "PromoterRevenueFunding" (
  "id" TEXT NOT NULL PRIMARY KEY, "earningId" TEXT NOT NULL, "sourceAllocationId" TEXT NOT NULL, "amount" DECIMAL(18,2) NOT NULL CHECK ("amount" > 0), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PromoterRevenueFunding_earningId_fkey" FOREIGN KEY ("earningId") REFERENCES "PromoterEarning"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PromoterRevenueFunding_sourceAllocationId_fkey" FOREIGN KEY ("sourceAllocationId") REFERENCES "CommissionAllocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PromoterRevenueFunding_earningId_sourceAllocationId_key" ON "PromoterRevenueFunding"("earningId","sourceAllocationId");
CREATE INDEX "PromoterRevenueFunding_sourceAllocationId_idx" ON "PromoterRevenueFunding"("sourceAllocationId");
ALTER TABLE "WithdrawalEarningAllocation" ADD COLUMN "promoterEarningId" TEXT;
ALTER TABLE "WithdrawalEarningAllocation" ADD CONSTRAINT "WithdrawalEarningAllocation_promoterEarningId_fkey" FOREIGN KEY ("promoterEarningId") REFERENCES "PromoterEarning"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "WithdrawalEarningAllocation_withdrawal_promoter_key" ON "WithdrawalEarningAllocation"("withdrawalRequestId","promoterEarningId");
CREATE INDEX "WithdrawalEarningAllocation_promoterEarningId_status_idx" ON "WithdrawalEarningAllocation"("promoterEarningId","status");
ALTER TABLE "WithdrawalEarningAllocation" DROP CONSTRAINT "WithdrawalEarningAllocation_earning_fk_xor_check";
ALTER TABLE "WithdrawalEarningAllocation" ADD CONSTRAINT "WithdrawalEarningAllocation_earning_fk_xor_check" CHECK (
 ("earningType" = 'STORE' AND "storeEarningId" IS NOT NULL AND "driverEarningId" IS NULL AND "promoterEarningId" IS NULL) OR
 ("earningType" = 'DRIVER' AND "driverEarningId" IS NOT NULL AND "storeEarningId" IS NULL AND "promoterEarningId" IS NULL) OR
 ("earningType" = 'PROMOTER' AND "promoterEarningId" IS NOT NULL AND "storeEarningId" IS NULL AND "driverEarningId" IS NULL)
);

ALTER TABLE "PromoterEarning" ADD CONSTRAINT "PromoterEarning_fundingLedgerJournalId_fkey" FOREIGN KEY ("fundingLedgerJournalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PromoterEarning" ADD CONSTRAINT "PromoterEarning_releaseLedgerJournalId_fkey" FOREIGN KEY ("releaseLedgerJournalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PromoterEarning" ADD CONSTRAINT "PromoterEarning_reversalLedgerJournalId_fkey" FOREIGN KEY ("reversalLedgerJournalId") REFERENCES "LedgerJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
