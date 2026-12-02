-- Forward additive migration: Persist per-line store-funded promotion discount allocations
-- so sellerSettlementBasisAmount = merchandiseBasisAmount + modifierBasisAmount - storeFundedDiscountAmount
-- reconciles deterministically at the PostgreSQL constraint boundary.
ALTER TABLE "MarketplaceCheckoutSettlementLineAllocation"
  ADD COLUMN IF NOT EXISTS "storeFundedDiscountAmount" DECIMAL(18, 2) NOT NULL DEFAULT 0;

ALTER TABLE "MarketplaceCheckoutSettlementLineAllocation"
  DROP CONSTRAINT IF EXISTS "MarketplaceCheckoutSettlementLineAllocation_amount_check";

ALTER TABLE "MarketplaceCheckoutSettlementLineAllocation"
  ADD CONSTRAINT "MarketplaceCheckoutSettlementLineAllocation_amount_check" CHECK (
    "merchandiseBasisAmount" >= 0
    AND "modifierBasisAmount" >= 0
    AND "storeFundedDiscountAmount" >= 0
    AND "sellerSettlementBasisAmount" >= 0
    AND "sellerSettlementBasisAmount" = "merchandiseBasisAmount" + "modifierBasisAmount" - "storeFundedDiscountAmount"
    AND "attributedCommissionAmount" >= 0
    AND "netStoreEarningAmount" >= 0
    AND "sellerSettlementBasisAmount" - "attributedCommissionAmount" = "netStoreEarningAmount"
    AND "roundingSequence" >= 0
  );
