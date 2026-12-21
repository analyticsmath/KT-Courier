import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { isMarketplaceLoyaltyFulfilled } from "@/lib/rewards/marketplace-loyalty-completion";

const delivered = { status: "SETTLED", derivedStatus: "DELIVERED", financialResolutionStatus: "UNCHANGED", operationalScope: "LIVE" };
const input = { orderStatus: "CONFIRMED", cashRequired: new Prisma.Decimal(0), groups: [delivered] };
describe("marketplace loyalty completion", () => {
  it("requires all store groups to settle and complete delivery, not payment confirmation", () => {
    expect(isMarketplaceLoyaltyFulfilled(input)).toBe(true);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, groups: [] })).toBe(false);
    for (const derivedStatus of ["AWAITING_STORE_REVIEW", "PREPARING", "IN_TRANSIT", "RECONCILIATION_REQUIRED", "REJECTED_OR_CANCELLED"]) {
      expect(isMarketplaceLoyaltyFulfilled({ ...input, groups: [delivered, { ...delivered, derivedStatus }] })).toBe(false);
    }
  });
  it("blocks partly settled or unresolved amounts and historical simulations", () => {
    expect(isMarketplaceLoyaltyFulfilled({ ...input, groups: [{ ...delivered, status: "PENDING_SETTLEMENT" }] })).toBe(false);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, groups: [{ ...delivered, financialResolutionStatus: "REFUND_PROCESSING" }] })).toBe(false);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, groups: [{ ...delivered, financialResolutionStatus: "REFUND_COMPLETED" }] })).toBe(true);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, groups: [{ ...delivered, operationalScope: "HISTORICAL" }] })).toBe(false);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, cashRequired: new Prisma.Decimal(1) })).toBe(false);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, cashRequired: new Prisma.Decimal(1), cashFundingVerified: true })).toBe(true);
    expect(isMarketplaceLoyaltyFulfilled({ ...input, orderStatus: "CANCELLED" })).toBe(false);
  });
});
