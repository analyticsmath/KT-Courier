import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { allocatePromoterRevenue } from "@/lib/promoters/revenue-funding-policy";
import { CommissionPlanCreateSchema } from "@/lib/validation/commissions";

const money = (amount: string) => new Prisma.Decimal(amount);
const source = (id: string, amount: string, alreadyFunded = "0") => ({ id, amount: money(amount), alreadyFunded: money(alreadyFunded) });
describe("revenue-funded KT50 rewards", () => {
  it("uses unique actual source revenue deterministically, net of previous funding", () => {
    expect(allocatePromoterRevenue(money("12.31"), [source("b", "10.00"), source("a", "7.31", "1.00")])?.map(row => [row.sourceAllocationId, row.amount.toFixed(2)])).toEqual([["a", "6.31"], ["b", "6.00"]]);
  });
  it("never creates partial, unfunded or duplicate incentives", () => {
    expect(allocatePromoterRevenue(money("10.01"), [source("a", "10")])).toBeNull();
    expect(allocatePromoterRevenue(money("1"), [source("a", "6"), source("a", "6")])).toBeNull();
    expect(allocatePromoterRevenue(money("1"), [source("a", "6", "6")])).toBeNull();
    expect(allocatePromoterRevenue(money("1.001"), [source("a", "6")])).toBeNull();
    expect(allocatePromoterRevenue(money("0"), [source("a", "6")])).toBeNull();
  });
  it("uses only an independently governed, dedicated programme scope", () => {
    const base = { operationId: "create-kt50-plan", subjectType: "COURIER_ORDER", scopeKey: "PROMOTER:KT50_CUSTOMERS", basisType: "ORDER_SUBTOTAL", effectiveFrom: "2026-12-17T00:00:00.000Z", calculationVersion: "reward-v1", rules: [{ ruleCode: "KT50_REWARD", allocationType: "BENEFICIARY_COMMISSION_PAYABLE", beneficiaryType: "PROMOTER", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 100, priority: 1 }] };
    expect(CommissionPlanCreateSchema.safeParse(base).success).toBe(true);
    expect(CommissionPlanCreateSchema.safeParse({ ...base, rules: [{ ...base.rules[0], beneficiaryType: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE" }] }).success).toBe(false);
    expect(CommissionPlanCreateSchema.safeParse({ ...base, scopeKey: "PROMOTER:bad" }).success).toBe(false);
    expect(CommissionPlanCreateSchema.safeParse({ ...base, subjectType: "MARKETPLACE_STORE_ORDER" }).success).toBe(false);
  });
});
