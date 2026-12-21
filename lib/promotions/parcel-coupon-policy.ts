import { Prisma } from "@prisma/client";
import type { PricingCalculationResult } from "@/lib/pricing/types";
import { roundMoney } from "@/lib/pricing/money";

type CouponTerms = {
  discountMechanism: string;
  percentageValue: Prisma.Decimal | null;
  fixedAmount: Prisma.Decimal | null;
  maximumDiscountAmount: Prisma.Decimal | null;
  minimumEligibleSubtotal: Prisma.Decimal | null;
};

/** Coupons are prospective reductions of the pre-VAT fare, not cash transfers. */
export function parcelCouponDiscount(subtotal: Prisma.Decimal, terms: CouponTerms): Prisma.Decimal | null {
  if (!subtotal.isFinite() || subtotal.lte(0) || (terms.minimumEligibleSubtotal && subtotal.lt(terms.minimumEligibleSubtotal))) return null;
  const raw = terms.discountMechanism === "PERCENTAGE" && terms.percentageValue?.gt(0) && terms.percentageValue.lte(10000)
    ? subtotal.mul(terms.percentageValue).div(10000)
    : terms.discountMechanism === "FIXED_AMOUNT" && terms.fixedAmount?.gt(0) ? terms.fixedAmount : null;
  if (!raw) return null;
  const discount = Prisma.Decimal.min(roundMoney(raw), terms.maximumDiscountAmount ?? roundMoney(raw), subtotal.minus("2.00"));
  return discount.gte("0.01") ? roundMoney(discount) : null;
}

export function applyParcelCouponCalculation(calculation: PricingCalculationResult, discount: Prisma.Decimal): PricingCalculationResult {
  if (!discount.isFinite() || discount.lte(0) || discount.gte(calculation.subtotal) || !discount.eq(roundMoney(discount))) throw new Error("Invalid parcel coupon discount.");
  const subtotal = calculation.subtotal.minus(discount);
  const taxAmount = roundMoney(subtotal.mul(calculation.taxRate));
  const vat = calculation.lineItems.find(line => line.code === "VAT");
  return {
    ...calculation, subtotal, taxAmount, total: subtotal.plus(taxAmount),
    lineItems: [
      ...calculation.lineItems.filter(line => line.code !== "VAT"),
      { code: "COUPON_DISCOUNT", label: "Parcel coupon discount", quantity: null, unitRate: null, amount: discount.negated() },
      ...(vat ? [{ ...vat, amount: taxAmount }] : []),
    ],
  };
}
