/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";
import { createPrismaSubscriptionPlanLifecycleRepository } from "@/lib/subscriptions/prisma-subscription-plan.repository";
function fixture(status = "UNDER_REVIEW") {
  const plan = { id: "plan-1", programId: "program-1", status, program: { status: "DRAFT" }, approvedByUserId: status === "APPROVED" ? "reviewer" : null, approvedAt: status === "APPROVED" ? new Date() : null };
  const tx = { $queryRaw: vi.fn(), subscriptionPlanVersion: { findUnique: vi.fn(async () => plan), update: vi.fn() }, subscriptionPlanVersionStatusHistory: { findFirst: vi.fn(async ({where}) => ({ actorUserId: where.toStatus === "DRAFT" ? "maker" : "submitter" })), create: vi.fn() }, subscriptionProgram: { updateMany: vi.fn() } };
  const db = { $transaction: (callback: any) => callback(tx) };
  return { tx, repo: createPrismaSubscriptionPlanLifecycleRepository(db) };
}
describe("subscription plan governance", () => {
  it.each(["maker","submitter"])("refuses independent approval by the %s", async actorUserId => {
    const { tx, repo } = fixture();
    await expect(repo.transitionPlan({ id:"plan-1", from:"UNDER_REVIEW",to:"APPROVED",actorUserId,operationId:"approval-001" })).rejects.toThrow(/different authorized administrator/);
    expect(tx.subscriptionPlanVersion.update).not.toHaveBeenCalled();
  });
  it("records an independent review and does not publish the draft programme yet", async () => {
    const { tx, repo } = fixture();
    await repo.transitionPlan({ id:"plan-1",from:"UNDER_REVIEW",to:"APPROVED",actorUserId:"reviewer",operationId:"approval-002" });
    expect(tx.subscriptionPlanVersion.update).toHaveBeenCalledWith(expect.objectContaining({data: expect.objectContaining({status:"APPROVED",approvedByUserId:"reviewer"})}));
    expect(tx.subscriptionProgram.updateMany).not.toHaveBeenCalled();
  });
  it("publishes the approved programme atomically when its plan activates", async () => {
    const { tx, repo } = fixture("APPROVED");
    await repo.transitionPlan({ id:"plan-1",from:"APPROVED",to:"ACTIVE",actorUserId:"operator",operationId:"activation-001" });
    expect(tx.subscriptionProgram.updateMany).toHaveBeenCalledWith({where:{id:"program-1",status:"DRAFT"},data:{status:"ACTIVE"}});
    expect(tx.subscriptionPlanVersion.update).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({status:"ACTIVE"})}));
  });
});
