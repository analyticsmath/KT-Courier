ALTER TYPE "CatalogMediaPurpose" ADD VALUE IF NOT EXISTS 'STORE_PROMOTIONAL_BANNER';
CREATE TYPE "SellerStorefrontBannerStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'ACTIVE', 'PAUSED', 'REJECTED', 'WITHDRAWN');
CREATE TABLE "SellerStorefrontBanner" (
  "id" TEXT NOT NULL,
  "publicReference" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "altText" TEXT NOT NULL,
  "productReference" TEXT,
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL,
  "status" "SellerStorefrontBannerStatus" NOT NULL DEFAULT 'SUBMITTED',
  "submittedByUserId" TEXT NOT NULL,
  "reviewedByUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewReason" TEXT,
  "operationHash" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SellerStorefrontBanner_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SellerStorefrontBanner_dates_check" CHECK ("endsAt" > "startsAt"),
  CONSTRAINT "SellerStorefrontBanner_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SellerStorefrontBanner_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "CatalogMediaAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SellerStorefrontBanner_publicReference_key" ON "SellerStorefrontBanner"("publicReference");
CREATE INDEX "SellerStorefrontBanner_storeId_status_startsAt_endsAt_idx" ON "SellerStorefrontBanner"("storeId", "status", "startsAt", "endsAt");
CREATE INDEX "SellerStorefrontBanner_assetId_status_idx" ON "SellerStorefrontBanner"("assetId", "status");
