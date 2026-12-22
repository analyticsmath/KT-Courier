import { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ promoterProgramVersion: { findMany: vi.fn() }, commissionPlan: { findMany: vi.fn() } }));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
import { getPublishedPromoterRewardTerms } from "@/lib/promoters/published-programme-terms";
const start = new Date("2026-09-01");
it("projects approved economic terms without exposing internal plan/source/actor IDs", async () => {
  db.promoterProgramVersion.findMany.mockResolvedValue([{ publicReference: "PPV-SAFE", startsAt: start, endsAt: null, qualificationHoldDays: 7, qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", commissionPlanVersionId: "PRIVATE-PLAN-ID", program: { code: "KT50" }, rankDefinitions: [{ code: "STARTER", displayName: "Starter" }], bonusRules: { rewards: [{ code: "REPEAT_SPEND", trigger: "CUSTOMER_SPENDING_COMMISSION", requiredRankCode: "STARTER", amountType: "PERCENTAGE", amount: 5, activityWindowDays: 60 }] } }]);
  const plan = { id: "PRIVATE-PLAN-ID", status: "ACTIVE", scopeKey: "PROMOTER:KT50", approvedByUserId: "PRIVATE-APPROVER-ID", createdByUserId: "PRIVATE-MAKER-ID", effectiveFrom: start, effectiveUntil: null, basisType: "ORDER_SUBTOTAL", rules: [{ beneficiaryType: "PROMOTER", allocationType: "BENEFICIARY_COMMISSION_PAYABLE", calculationMethod: "FIXED_AMOUNT", fixedAmount: new Prisma.Decimal(5) }] };
  db.commissionPlan.findMany.mockResolvedValue([plan]);
  const terms = (await getPublishedPromoterRewardTerms(["PPV-SAFE"])).get("PPV-SAFE")!;
  expect(terms).toEqual({ eligible: true, holdDays: 7, direct: ["R5.00"], supplemental: ["Recurring customer spending commission · Starter or higher · 5.00% of settled platform commission · 60 days after first qualification"] });
  expect(JSON.stringify(terms)).not.toContain("PRIVATE-");
  db.commissionPlan.findMany.mockResolvedValue([{ ...plan, status: "RETIRED" }]);
  expect((await getPublishedPromoterRewardTerms(["PPV-SAFE"])).get("PPV-SAFE")).toMatchObject({ eligible: false, direct: [] });
});
