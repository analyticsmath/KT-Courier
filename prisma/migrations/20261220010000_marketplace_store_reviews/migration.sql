-- Keep seller ratings distinct from parcel, driver and product reviews.
-- Existing review records are not reclassified or rewritten.
CREATE TABLE "MarketplaceStoreReview" (
  "id" TEXT NOT NULL,
  "marketplaceStoreOrderId" TEXT NOT NULL,
  "rating" INTEGER NOT NULL CHECK ("rating" BETWEEN 1 AND 5),
  "body" TEXT NOT NULL CHECK (char_length("body") BETWEEN 3 AND 2000),
  "response" TEXT CHECK ("response" IS NULL OR char_length("response") BETWEEN 3 AND 2000),
  "respondedByUserId" TEXT,
  "respondedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MarketplaceStoreReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MarketplaceStoreReview_marketplaceStoreOrderId_fkey" FOREIGN KEY ("marketplaceStoreOrderId") REFERENCES "MarketplaceStoreOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MarketplaceStoreReview_response_evidence" CHECK (
    ("response" IS NULL AND "respondedByUserId" IS NULL AND "respondedAt" IS NULL) OR
    ("response" IS NOT NULL AND "respondedByUserId" IS NOT NULL AND "respondedAt" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "MarketplaceStoreReview_marketplaceStoreOrderId_key" ON "MarketplaceStoreReview"("marketplaceStoreOrderId");
CREATE INDEX "MarketplaceStoreReview_createdAt_idx" ON "MarketplaceStoreReview"("createdAt");
