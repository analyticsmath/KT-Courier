-- Existing checkout snapshots continue to require their physical reservations.
-- New snapshots record the seller's inventory model at review, including for
-- cancellation after the catalog has changed.
ALTER TABLE "MarketplaceCheckoutLineSnapshot"
  ADD COLUMN "inventoryTrackingMode" "CatalogInventoryTrackingMode";
