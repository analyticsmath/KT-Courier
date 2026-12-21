/** A marketplace order's CONFIRMED status records commercial payment acceptance,
 * not successful delivery. All store groups must complete their operational
 * fulfilment before provider-funded loyalty points can be earned. */
export function isMarketplaceLoyaltyFulfilled(input: {
  orderStatus: string;
  cashRequired: { isZero(): boolean };
  cashFundingVerified?: boolean;
  groups: readonly { status: string; derivedStatus: string; financialResolutionStatus: string; operationalScope: string }[];
}): boolean {
  return input.orderStatus === "CONFIRMED" && (input.cashRequired.isZero() || input.cashFundingVerified === true) &&
    input.groups.length > 0 && input.groups.every(group =>
      group.operationalScope === "LIVE" && group.status === "SETTLED" && group.derivedStatus === "DELIVERED" &&
      ["UNCHANGED", "REFUND_COMPLETED"].includes(group.financialResolutionStatus));
}
