import { describe, expect, it } from "vitest";
import { assertNegotiatedStoreCommission } from "@/lib/services/commission-plan.service";
const rule = {
  ruleCode: "PLATFORM_COMMISSION", beneficiaryType: "PLATFORM" as const,
  allocationType: "PLATFORM_COMMISSION_REVENUE" as const,
  calculationMethod: "PERCENTAGE_BPS" as const, priority: 1,
};
const plan = { subjectType: "MARKETPLACE_STORE_ORDER" as const, basisType: "ORDER_SUBTOTAL" as const };
describe("negotiated store commissions", () => {
  it.each([800, 900, 1000])("accepts %s basis points", rate => {
    expect(() => assertNegotiatedStoreCommission({ ...plan, rules: [{ ...rule, rateBasisPoints: rate }] })).not.toThrow();
  });
  it.each([0, 799, 1001, 10000])("rejects out-of-range %s basis points", rate => {
    expect(() => assertNegotiatedStoreCommission({ ...plan, rules: [{ ...rule, rateBasisPoints: rate }] })).toThrow();
  });
  it("rejects fixed amounts, artificial caps, delivery fee basis and multiple allocations", () => {
    expect(() => assertNegotiatedStoreCommission({ ...plan, rules: [{ ...rule, calculationMethod: "FIXED_AMOUNT", fixedAmount: "1.00" }] })).toThrow();
    expect(() => assertNegotiatedStoreCommission({ ...plan, rules: [{ ...rule, rateBasisPoints: 900, maximumAmount: "1.00" }] })).toThrow();
    expect(() => assertNegotiatedStoreCommission({ ...plan, basisType: "ORDER_TOTAL", rules: [{ ...rule, rateBasisPoints: 900 }] })).toThrow();
    expect(() => assertNegotiatedStoreCommission({ ...plan, rules: [{ ...rule, rateBasisPoints: 800 }, { ...rule, rateBasisPoints: 200, priority: 2 }] })).toThrow();
  });
});
