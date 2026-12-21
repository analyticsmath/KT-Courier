import { Prisma } from "@prisma/client";
import { z } from "zod";

const money = z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/);
const positive = money.refine(value => new Prisma.Decimal(value).gt(0), "Amount must be positive.");

export const cashbackOfferSchema = z.object({
  operationId: z.uuid(),
  name: z.string().trim().min(3).max(120),
  description: z.string().trim().min(10).max(1000),
  mechanism: z.enum(["PERCENTAGE", "FIXED_AMOUNT"]),
  value: positive,
  minimumAmount: money,
  maximumAmount: positive,
  approvedBudget: positive,
  perCustomerLimit: z.number().int().min(1).max(1000),
  customerIds: z.array(z.string().min(1).max(128)).max(1000),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
}).strict().superRefine((input, ctx) => {
  const add = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (input.mechanism === "PERCENTAGE" && new Prisma.Decimal(input.value).gt(100)) add("value", "Percentage cannot exceed 100.");
  if (new Prisma.Decimal(input.maximumAmount).gt(input.approvedBudget)) add("approvedBudget", "The approved budget must cover at least one maximum award.");
  if (new Date(input.endsAt) <= new Date(input.startsAt) || new Date(input.endsAt).getTime() - new Date(input.startsAt).getTime() > 366 * 86400000) add("endsAt", "Choose an end after the start, within 366 days.");
  if (new Set(input.customerIds).size !== input.customerIds.length) add("customerIds", "Each customer must be selected once.");
});

export type CashbackPolicy = Readonly<{
  mechanism: "PERCENTAGE" | "FIXED_AMOUNT";
  value: Prisma.Decimal;
  minimumAmount: Prisma.Decimal;
  maximumAmount: Prisma.Decimal;
  startsAt: Date;
  endsAt: Date;
  activatedAt: Date | null;
  endedAt: Date | null;
  customerIds: readonly string[];
}>;

// The campaign is selected by verified payment time; a late delivery can
// earn the original offer, but an activated campaign cannot award past sales.
export function cashbackPolicyApplies(policy: CashbackPolicy, userId: string, paidAt: Date): boolean {
  return policy.activatedAt !== null && paidAt >= policy.activatedAt &&
    paidAt >= policy.startsAt && paidAt < policy.endsAt &&
    (!policy.endedAt || paidAt < policy.endedAt) &&
    (policy.customerIds.length === 0 || policy.customerIds.includes(userId));
}

export function cashbackBasis(paid: Prisma.Decimal, vat: Prisma.Decimal, refunded: Prisma.Decimal): Prisma.Decimal {
  if ([paid, vat, refunded].some(value => !value.isFinite() || value.lt(0))) throw new Error("Invalid cashback funding evidence.");
  return Prisma.Decimal.max(0, paid.minus(vat).minus(refunded)).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
}

export function cashbackAward(policy: CashbackPolicy, basis: Prisma.Decimal): Prisma.Decimal {
  if (!basis.isFinite() || basis.lt(0) || !policy.minimumAmount.isFinite() || policy.minimumAmount.lt(0) ||
      !policy.value.isFinite() || !policy.value.gt(0) || !policy.maximumAmount.isFinite() || !policy.maximumAmount.gt(0) ||
      (policy.mechanism === "PERCENTAGE" && policy.value.gt(100))) throw new Error("Invalid cashback policy.");
  if (basis.isZero() || basis.lt(policy.minimumAmount)) return new Prisma.Decimal(0);
  const amount = policy.mechanism === "PERCENTAGE" ? basis.mul(policy.value).div(100) : policy.value;
  return Prisma.Decimal.min(basis, policy.maximumAmount, amount).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
}

export function cashbackRecoveryAmount(input: { issued: Prisma.Decimal; recovered: Prisma.Decimal; currentEntitlement: Prisma.Decimal }) {
  if (input.issued.lt(0) || input.recovered.lt(0) || input.recovered.gt(input.issued) || input.currentEntitlement.lt(0)) throw new Error("Invalid cashback recovery evidence.");
  return Prisma.Decimal.max(0, input.issued.minus(input.recovered).minus(input.currentEntitlement));
}
