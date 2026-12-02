-- Additive multi-order & partial daily COD remittance batches (P2-COD-03)

CREATE TABLE "DriverCashRemittanceBatch" (
    "id" TEXT NOT NULL,
    "driverProfileId" TEXT NOT NULL,
    "totalAmount" DECIMAL(18,2) NOT NULL,
    "remittanceMethod" TEXT NOT NULL DEFAULT 'BANK_DEPOSIT',
    "bankReference" TEXT NOT NULL,
    "depositDate" TEXT NOT NULL,
    "privateMediaObjectId" TEXT,
    "operationId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DriverCashRemittanceBatch_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DriverCashRemittanceBatch_totalAmount_positive" CHECK ("totalAmount" > 0)
);

CREATE TABLE "DriverCashRemittanceAllocation" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "cashOnDeliveryId" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reconciliationOperationId" TEXT NOT NULL,
    "journalId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DriverCashRemittanceAllocation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DriverCashRemittanceAllocation_amount_positive" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "DriverCashRemittanceBatch_privateMediaObjectId_key" ON "DriverCashRemittanceBatch"("privateMediaObjectId");
CREATE UNIQUE INDEX "DriverCashRemittanceBatch_operationId_key" ON "DriverCashRemittanceBatch"("operationId");
CREATE INDEX "DriverCashRemittanceBatch_driverProfileId_status_createdAt_idx" ON "DriverCashRemittanceBatch"("driverProfileId", "status", "createdAt");

CREATE UNIQUE INDEX "DriverCashRemittanceAllocation_reconciliationOperationId_key" ON "DriverCashRemittanceAllocation"("reconciliationOperationId");
CREATE UNIQUE INDEX "DriverCashRemittanceAllocation_journalId_key" ON "DriverCashRemittanceAllocation"("journalId");
CREATE UNIQUE INDEX "DriverCashRemittanceAllocation_batchId_orderId_key" ON "DriverCashRemittanceAllocation"("batchId", "orderId");
CREATE INDEX "DriverCashRemittanceAllocation_orderId_status_idx" ON "DriverCashRemittanceAllocation"("orderId", "status");
CREATE INDEX "DriverCashRemittanceAllocation_cashOnDeliveryId_status_idx" ON "DriverCashRemittanceAllocation"("cashOnDeliveryId", "status");

ALTER TABLE "DriverCashRemittanceBatch" ADD CONSTRAINT "DriverCashRemittanceBatch_privateMediaObjectId_fkey" FOREIGN KEY ("privateMediaObjectId") REFERENCES "PrivateMediaObject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DriverCashRemittanceBatch" ADD CONSTRAINT "DriverCashRemittanceBatch_driverProfileId_fkey" FOREIGN KEY ("driverProfileId") REFERENCES "DriverProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DriverCashRemittanceAllocation" ADD CONSTRAINT "DriverCashRemittanceAllocation_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "DriverCashRemittanceBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DriverCashRemittanceAllocation" ADD CONSTRAINT "DriverCashRemittanceAllocation_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DriverCashRemittanceAllocation" ADD CONSTRAINT "DriverCashRemittanceAllocation_cashOnDeliveryId_fkey" FOREIGN KEY ("cashOnDeliveryId") REFERENCES "CashOnDelivery"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
