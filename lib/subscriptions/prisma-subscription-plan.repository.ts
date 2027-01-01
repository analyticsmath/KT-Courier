import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
/* eslint-disable @typescript-eslint/no-explicit-any -- Phase 22 Prisma client generation is deferred. */
import { Prisma } from "@prisma/client";
import { SubscriptionError } from "./errors";
import { prisma } from "@/lib/db/prisma";
import type { SubscriptionPlanLifecycleRepository } from "@/lib/subscriptions/subscription-plan.service";

const db = prisma as any;
export function createPrismaSubscriptionPlanLifecycleRepository(database: any = db): SubscriptionPlanLifecycleRepository {
  return Object.freeze({
    async getPlan(reference) { const plan = await database.subscriptionPlanVersion.findUnique({ where: { publicReference: reference }, select: { id: true, status: true, currency: true, priceAmount: true, contractTermType: true, effectiveFrom: true, effectiveUntil: true } }); return plan && { ...plan, priceAmount: plan.priceAmount.toFixed(2) }; },
    async transitionPlan({ id, from, to, actorUserId, operationId, rejectionReason }) {
      await database.$transaction(async (tx: any) => {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SubscriptionPlanVersion" WHERE "id" = ${id} FOR UPDATE`);
        const plan = await tx.subscriptionPlanVersion.findUnique({ where: { id }, include: { program: true } });
        if (!plan || plan.status !== from) throw new SubscriptionError("SUBSCRIPTION_REVIEW_STALE", "The subscription plan has changed.");
        if (to === "APPROVED") {
          const submission = await tx.subscriptionPlanVersionStatusHistory.findFirst({ where: { planVersionId: id, toStatus: "UNDER_REVIEW" }, orderBy: { createdAt: "desc" } });
          const creation = await tx.subscriptionPlanVersionStatusHistory.findFirst({ where: { planVersionId: id, toStatus: "DRAFT" } });
          if (!submission?.actorUserId || ((submission.actorUserId === actorUserId || creation?.actorUserId === actorUserId) && !await isActiveSuperAdmin(tx, actorUserId))) throw new SubscriptionError("SUBSCRIPTION_ACCESS_DENIED", "A different authorized administrator must review the submitted plan.");
        }
        if (to === "ACTIVE") {
          if (!plan.approvedByUserId || !plan.approvedAt || plan.program.status === "RETIRED") throw new SubscriptionError("SUBSCRIPTION_PLAN_TRANSITION_INVALID", "The plan requires a recorded approval and an available programme.");
          // A draft programme becomes offerable only alongside its first approved active plan.
          await tx.subscriptionProgram.updateMany({ where: { id: plan.programId, status: "DRAFT" }, data: { status: "ACTIVE" } });
        }
        const at = new Date(); await tx.subscriptionPlanVersion.update({ where: { id }, data: { status: to, approvedByUserId: to === "APPROVED" ? actorUserId : plan.approvedByUserId, approvedAt: to === "APPROVED" ? at : plan.approvedAt, activatedAt: to === "ACTIVE" ? at : plan.activatedAt, retiredAt: to === "RETIRED" ? at : plan.retiredAt, rejectedAt: to === "REJECTED" ? at : plan.rejectedAt, rejectionReason: to === "REJECTED" ? rejectionReason : plan.rejectionReason } });
        await tx.subscriptionPlanVersionStatusHistory.create({ data: { planVersionId: id, fromStatus: from, toStatus: to, actorUserId, operationId, reasonCode: rejectionReason ?? null } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },
  });
}
