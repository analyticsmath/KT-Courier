import { expect, it, vi } from "vitest";
import { createCommissionPlanDraftInTransaction } from "@/lib/services/commission-plan.service";
import { ModuleCommercialPolicySchema, currentModulePricePolicy } from "@/lib/commercial/module-price-policy";
import { CommissionPlanCreateSchema, CommissionPlanUpdateSchema } from "@/lib/validation/commissions";

const updatedAt = "2026-10-03T00:00:00.000Z";
const policy = { sellerCommissionBps: 875, additionalPerKmZar: null, minimumDeliveryFeeZar: null, maximumDeliveryFeeZar: null, message: "Distance fee" };
const moduleSource = { id: "c123456789012345678901234", updatedAt };
const draft = {
  subjectType: "MARKETPLACE_STORE_ORDER", basisType: "ORDER_SUBTOTAL", scopeKey: "STORE:c223456789012345678901234",
  effectiveFrom: updatedAt, moduleSource, calculationVersion: "commission-v1", operationId: "store-draft-1",
  rules: [{ ruleCode: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", beneficiaryType: "PLATFORM", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 875, priority: 10 }],
} as const;

function transaction() {
  return {
    businessModule: { findFirst: vi.fn().mockResolvedValue({ id: moduleSource.id, code: "FOOD", updatedAt: new Date(updatedAt), commercialPolicy: policy }) },
    store: { findUnique: vi.fn().mockResolvedValue({ status: "PENDING" }) },
    commissionPlan: { aggregate: vi.fn().mockResolvedValue({ _max: { versionNumber: 1 } }), create: vi.fn().mockResolvedValue({ id: "created" }) },
    adminActivityLog: { create: vi.fn() },
  };
}

it("creates a pending seller draft at the reviewed rate and records its origin", async () => {
  const tx = transaction();
  const command = CommissionPlanCreateSchema.parse(draft);
  expect(CommissionPlanUpdateSchema.safeParse({ ...draft, expectedVersion: 0 }).success).toBe(false);
  await createCommissionPlanDraftInTransaction(tx as never, { ...command, actorUserId: "admin" });
  expect(tx.commissionPlan.create.mock.calls[0][0].data).toMatchObject({
    status: "DRAFT", scopeKey: draft.scopeKey, rules: { create: [{ rateBasisPoints: 875 }] },
  });
  expect(tx.adminActivityLog.create.mock.calls[0][0].data.metadata).toMatchObject({
    moduleId: moduleSource.id, moduleUpdatedAt: updatedAt, rateBasisPoints: 875,
  });
});

it.each(["missing", "old", "other rate"])("rejects %s module evidence before creating a plan", async condition => {
  const tx = transaction();
  if (condition === "missing") tx.businessModule.findFirst.mockResolvedValue(null);
  const command = { ...draft, actorUserId: "admin",
    moduleSource: { ...moduleSource, updatedAt: condition === "old" ? "2026-09-01T00:00:00.000Z" : updatedAt },
    rules: [{ ...draft.rules[0], rateBasisPoints: condition === "other rate" ? 900 : 875 }],
  };
  await expect(createCommissionPlanDraftInTransaction(tx as never, command)).rejects.toMatchObject({ code: "COMMISSION_INVALID_PLAN" });
  expect(tx.commissionPlan.create).not.toHaveBeenCalled();
});

it("keeps seller rates within 8–10% and out of buyer quotes", async () => {
  for (const sellerCommissionBps of [799, 1001, 900.5]) {
    expect(ModuleCommercialPolicySchema.safeParse({ ...policy, sellerCommissionBps }).success).toBe(false);
  }
  const tx = transaction();
  expect(await currentModulePricePolicy(moduleSource.id, tx as never)).toBeNull();
  tx.businessModule.findFirst.mockResolvedValue({ id: moduleSource.id, code: "FOOD", updatedAt: new Date(updatedAt),
    commercialPolicy: { ...policy, additionalPerKmZar: "2.00" } });
  expect((await currentModulePricePolicy(moduleSource.id, tx as never))?.policy).not.toHaveProperty("sellerCommissionBps");
});
