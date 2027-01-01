import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CommissionPlanActions } from "@/components/admin/CommissionPlanActions";
import { activateCommissionPlan, approveCommissionPlan, submitCommissionPlan } from "@/lib/services/commission-plan.service";
const db = vi.hoisted(() => ({
  commissionPlanStatusHistory: { findUnique: vi.fn() },
  commissionPlan: { findUnique: vi.fn(), update: vi.fn() },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: (work: (tx: typeof db) => unknown) => work(db) } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const expired = { id: "plan", subjectType: "MARKETPLACE_STORE_ORDER", effectiveUntil: new Date("2020-10-01T00:00:00Z") };
const render = (status: string, ended: boolean) => renderToStaticMarkup(createElement(CommissionPlanActions, {
  id: expired.id, status, expired: ended, canApprove: true, canReview: true,
}));
for (const [status, label, transition] of [
  ["DRAFT", "Submit for review", submitCommissionPlan],
  ["UNDER_REVIEW", "Approve", approveCommissionPlan],
  ["APPROVED", "Activate", activateCommissionPlan],
] as const) {
  it("rejects stale " + status + " actions on both sides", async () => {
    db.commissionPlan.findUnique.mockResolvedValue({ ...expired, status });
    await expect(transition("plan", "reviewer", "plan-check-1")).rejects.toMatchObject({ code: "COMMISSION_PLAN_EXPIRED" });
    expect(db.commissionPlan.update).not.toHaveBeenCalled();
    expect(render(status, true)).not.toContain(">" + label + "<");
    expect(render(status, false)).toContain(">" + label + "<");
  });
}
it("keeps history and retirement available", async () => {
  expect(render("UNDER_REVIEW", true)).toContain(">Reject<");
  expect(render("ACTIVE", true)).toContain(">Retire<");
  db.commissionPlanStatusHistory.findUnique.mockResolvedValueOnce({ toStatus: "APPROVED", actorUserId: "reviewer" });
  db.commissionPlan.findUnique.mockResolvedValueOnce(expired);
  await expect(approveCommissionPlan("plan", "reviewer", "original-request")).resolves.toMatchObject(expired);
  expect(db.commissionPlan.update).not.toHaveBeenCalled();
});
