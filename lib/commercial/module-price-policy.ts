import { Prisma, type PricingLineItemCode } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PricingError } from "@/lib/pricing/errors";
import { roundMoney } from "@/lib/pricing/money";
import type { PricingCalculationResult, PricingCalculationLineItem } from "@/lib/pricing/types";

const amount = z.string().regex(/^\d{1,8}(\.\d{1,2})?$/).nullable();
export const ModulePricePolicySchema = z.object({
  additionalPerKmZar: amount,
  minimumDeliveryFeeZar: amount,
  maximumDeliveryFeeZar: amount,
  message: z.string().trim().min(3).max(160),
}).strict().superRefine((policy, ctx) => {
  if (policy.minimumDeliveryFeeZar !== null && policy.maximumDeliveryFeeZar !== null &&
      new Prisma.Decimal(policy.minimumDeliveryFeeZar).gt(policy.maximumDeliveryFeeZar)) {
    ctx.addIssue({ code: "custom", path: ["maximumDeliveryFeeZar"], message: "Maximum fee must not be lower than the minimum." });
  }
});
// A seller rate can seed an agreement, but is never part of the buyer's
// pricing evidence or an automatic deduction from money already committed.
export const ModuleCommercialPolicySchema = ModulePricePolicySchema.safeExtend({
  maximumCodOrderZar: amount.optional(),
  sellerCommissionBps: z.number().int().min(800).max(1000).optional(),
});
export type ModuleCommercialPolicy = z.infer<typeof ModuleCommercialPolicySchema>;
export type ModulePricePolicy = z.infer<typeof ModulePricePolicySchema>;
export type ModulePriceSnapshot = Readonly<{ moduleId: string; moduleCode: string; updatedAt: string; policy: ModulePricePolicy }>;

export async function currentModulePricePolicy(moduleId: string | null | undefined, database: Pick<Prisma.TransactionClient, "businessModule"> = prisma): Promise<ModulePriceSnapshot | null> {
  if (!moduleId) return null;
  const moduleRecord = await database.businessModule.findFirst({ where: { id: moduleId, enabled: true, publicEnabled: true, archivedAt: null }, select: { id: true, code: true, updatedAt: true, commercialPolicy: true } });
  if (!moduleRecord) throw new PricingError("BUSINESS_MODULE_UNAVAILABLE", "This commercial module is no longer available. Request a new quote.", 409);
  if (moduleRecord.commercialPolicy == null) return null;
  const parsed = ModuleCommercialPolicySchema.safeParse(moduleRecord.commercialPolicy);
  if (!parsed.success) throw new PricingError("BUSINESS_MODULE_PRICING_INVALID", "Module pricing requires an approved configuration. Contact operations.", 409);
  const { additionalPerKmZar, minimumDeliveryFeeZar, maximumDeliveryFeeZar, message } = parsed.data;
  if (additionalPerKmZar === null && minimumDeliveryFeeZar === null && maximumDeliveryFeeZar === null) return null;
  return { moduleId: moduleRecord.id, moduleCode: moduleRecord.code, updatedAt: moduleRecord.updatedAt.toISOString(),
    policy: { additionalPerKmZar, minimumDeliveryFeeZar, maximumDeliveryFeeZar, message } };
}

/** Explicit additive module rate, then floor, then hard quote ceiling.
 * The ceiling is a serviceability limit, not an undisclosed discount.
 * All terms apply before VAT and any subsequently approved customer coupon. */
export function moduleDeliveryAdjustments(subtotal: Prisma.Decimal, distanceKm: Prisma.Decimal, snapshot: ModulePriceSnapshot | null): { subtotal: Prisma.Decimal; items: PricingCalculationLineItem[] } {
  if (!snapshot) return { subtotal, items: [] };
  const { policy } = snapshot;
  const items: PricingCalculationLineItem[] = [];
  const add = (code: PricingLineItemCode, label: string, value: Prisma.Decimal, quantity: Prisma.Decimal | null = null, unitRate: Prisma.Decimal | null = null) => {
    const amount = roundMoney(value);
    if (amount.gt(0)) {
      items.push({ code, label, quantity, unitRate, amount, metadata: { moduleId: snapshot.moduleId, moduleCode: snapshot.moduleCode, moduleVersion: snapshot.updatedAt } });
      subtotal = subtotal.add(amount);
    }
  };
  if (policy.additionalPerKmZar !== null) {
    const rate = new Prisma.Decimal(policy.additionalPerKmZar);
    add("DISTANCE_FEE", policy.message, distanceKm.mul(rate), distanceKm, rate);
  }
  if (policy.minimumDeliveryFeeZar !== null) {
    const floor = new Prisma.Decimal(policy.minimumDeliveryFeeZar);
    if (subtotal.lt(floor)) add("MINIMUM_CHARGE_ADJUSTMENT", "Module minimum delivery fee", floor.sub(subtotal));
  }
  if (policy.maximumDeliveryFeeZar !== null && subtotal.gt(policy.maximumDeliveryFeeZar)) {
    throw new PricingError("BUSINESS_MODULE_FEE_LIMIT", "This route exceeds the module's approved delivery fee limit. Contact operations for a reviewed quote.", 409);
  }
  return { subtotal: roundMoney(subtotal), items };
}

export function withModuleDeliveryPricing(calculation: PricingCalculationResult, snapshot: ModulePriceSnapshot | null, taxEnabled: boolean): PricingCalculationResult {
  if (!snapshot) return calculation;
  const updated = moduleDeliveryAdjustments(calculation.subtotal, calculation.billableDistanceKm, snapshot);
  const taxAmount = taxEnabled ? roundMoney(updated.subtotal.mul(calculation.taxRate)) : new Prisma.Decimal(0);
  return { ...calculation, subtotal: updated.subtotal, taxAmount, total: roundMoney(updated.subtotal.add(taxAmount)),
    lineItems: [...calculation.lineItems.filter(item => item.code !== "VAT"), ...updated.items,
      ...(taxEnabled ? [{ code: "VAT" as const, label: "VAT", amount: taxAmount, quantity: null, unitRate: calculation.taxRate }] : [])] };
}
