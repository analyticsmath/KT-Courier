import { Prisma } from "@prisma/client";
import type { AppliedCommercialSurcharge } from "@/lib/commercial/configuration.service";
import { moduleDeliveryAdjustments, type ModulePriceSnapshot } from "@/lib/commercial/module-price-policy";
import { roundMoney } from "@/lib/pricing/money";
import { hasHighRiskRegion } from "@/lib/settings/high-risk-region-policy";

/** Risk is separate from a monetary surcharge. Unknown locality is handled
 * by the fail-closed cash policy; it is not an invented customer charge. */
export function marketplaceMatrixHighRisk(input: { originRegionId: string | null; destinationRegionId: string | null; highRiskRegionIds: readonly string[]; matchedAreaIds: readonly string[] }): boolean {
  return hasHighRiskRegion(input.originRegionId, input.destinationRegionId, input.highRiskRegionIds)
    || input.matchedAreaIds.length > 0;
}

/** Shared by the actual quote and the disposable operational proof.
 * Percentages apply to the approved matrix base, not to other surcharges. */
export function calculateMarketplaceMatrixFee(input: { base: Prisma.Decimal; distanceKm: Prisma.Decimal; surcharges: readonly AppliedCommercialSurcharge[]; modulePricing: ModulePriceSnapshot | null; tax: { enabled: boolean; rate: Prisma.Decimal } }) {
  const surcharges = input.surcharges.map(s => ({
    code: "RULE_SURCHARGE" as const,
    label: s.customerMessage ?? s.reason,
    amount: roundMoney(s.calculationType === "PERCENTAGE" ? input.base.mul(s.value) : s.value),
    currency: "ZAR",
    metadata: { commercialSurchargeId: s.id, stableKey: s.stableKey, versionNumber: String(s.versionNumber) },
  })).filter(s => s.amount.gt(0));
  const adjustment = moduleDeliveryAdjustments(surcharges.reduce((sum, s) => sum.add(s.amount), input.base), input.distanceKm, input.modulePricing);
  const taxRate = input.tax.enabled ? input.tax.rate : new Prisma.Decimal(0);
  const taxAmount = roundMoney(adjustment.subtotal.mul(taxRate));
  return { subtotal: adjustment.subtotal, taxRate, taxAmount, total: adjustment.subtotal.add(taxAmount), items: [...surcharges, ...adjustment.items] };
}
