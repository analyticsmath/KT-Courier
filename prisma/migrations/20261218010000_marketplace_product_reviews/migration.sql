CREATE TABLE "MarketplaceProductReview" (
    "id" TEXT NOT NULL,
    "orderLineId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL CHECK ("rating" BETWEEN 1 AND 5),
    "body" TEXT NOT NULL CHECK (char_length("body") BETWEEN 3 AND 2000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketplaceProductReview_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MarketplaceProductReview_orderLineId_fkey" FOREIGN KEY ("orderLineId") REFERENCES "MarketplaceOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MarketplaceProductReview_orderLineId_key" ON "MarketplaceProductReview"("orderLineId");
CREATE INDEX "MarketplaceProductReview_createdAt_idx" ON "MarketplaceProductReview"("createdAt");

ALTER TABLE "Store" ADD COLUMN "recommendedRank" INTEGER CHECK ("recommendedRank" BETWEEN 1 AND 10000);
