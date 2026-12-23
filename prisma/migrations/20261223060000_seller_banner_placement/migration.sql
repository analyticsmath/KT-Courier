-- Preserve existing approved banners at their original display location.
CREATE TYPE "SellerStorefrontBannerPlacement" AS ENUM ('STOREFRONT_HEADER', 'AFTER_CATALOG');
ALTER TABLE "SellerStorefrontBanner" ADD COLUMN "placement" "SellerStorefrontBannerPlacement" NOT NULL DEFAULT 'STOREFRONT_HEADER';
CREATE INDEX "SellerStorefrontBanner_placement_schedule_idx" ON "SellerStorefrontBanner"("storeId", "placement", "status", "startsAt", "endsAt");
