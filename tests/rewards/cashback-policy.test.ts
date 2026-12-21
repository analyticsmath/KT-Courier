import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { cashbackAward, cashbackBasis, cashbackOfferSchema, cashbackPolicyApplies, cashbackRecoveryAmount } from "@/lib/rewards/cashback-policy";

const d = (value: string | number) => new Prisma.Decimal(value);
const day = (date: string) => new Date(date + "T00:00:00Z");
const policy = {
  mechanism: "PERCENTAGE" as const, value: d(10), minimumAmount: d(100), maximumAmount: d(30),
  startsAt: day("2026-12-01"), endsAt: day("2027-01-01"), activatedAt: day("2026-12-04"), endedAt: null, customerIds: ["a"],
};
const input = {
  operationId: "fc7b86c4-0413-4aae-82f6-ce0f2691cc3f", name: "Holiday cashback", description: "Verified qualified purchases only",
  mechanism: "PERCENTAGE", value: "10", minimumAmount: "100", maximumAmount: "30", approvedBudget: "1000", perCustomerLimit: 1,
  startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2027-01-01T00:00:00.000Z", customerIds: ["a"],
};
describe("cashback offer financial constraints", () => {
  it("validates percentages, limits, exact money and scope", () => {
    expect(cashbackOfferSchema.safeParse(input).success).toBe(true);
    for (const patch of [{ value: "101" }, { maximumAmount: "0" }, { approvedBudget: "29" }, { value: "1.001" }, { value: "1e2" }, { customerIds: ["a", "a"] }, { endsAt: input.startsAt }, { perCustomerLimit: 0 }]) {
      expect(cashbackOfferSchema.safeParse({ ...input, ...patch }).success).toBe(false);
    }
  });
  it("honors duration, independent activation timing and audience", () => {
    expect(cashbackPolicyApplies(policy, "a", day("2026-12-03"))).toBe(false);
    expect(cashbackPolicyApplies(policy, "b", day("2026-12-05"))).toBe(false);
    expect(cashbackPolicyApplies(policy, "a", day("2027-01-01"))).toBe(false);
    expect(cashbackPolicyApplies(policy, "a", day("2026-12-04"))).toBe(true);
    expect(cashbackPolicyApplies({ ...policy, endedAt: day("2026-12-06") }, "a", day("2026-12-06"))).toBe(false);
  });
  it("limits net card spend, maximum, minimum, fixed rewards and rounding", () => {
    expect(cashbackBasis(d(150), d(15), d(35)).eq(100)).toBe(true);
    expect(cashbackBasis(d(50), d(15), d(50)).isZero()).toBe(true);
    expect(cashbackAward(policy, d("99.99")).isZero()).toBe(true);
    expect(cashbackAward(policy, d("123.49")).eq("12.34")).toBe(true);
    expect(cashbackAward(policy, d(400)).eq(30)).toBe(true);
    expect(cashbackAward({ ...policy, mechanism: "FIXED_AMOUNT", value: d(50), minimumAmount: d(0) }, d(20)).eq(20)).toBe(true);
  });
  it("recovers only outstanding overpayment, never rewards refund activity", () => {
    expect(cashbackRecoveryAmount({ issued: d(30), recovered: d(10), currentEntitlement: d(12) }).eq(8)).toBe(true);
    expect(cashbackRecoveryAmount({ issued: d(30), recovered: d(10), currentEntitlement: d(25) }).isZero()).toBe(true);
    expect(() => cashbackRecoveryAmount({ issued: d(30), recovered: d(31), currentEntitlement: d(0) })).toThrow();
  });
});
