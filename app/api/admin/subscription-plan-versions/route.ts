import type { NextRequest } from "next/server";
import { Prisma, SubscriptionBenefitType, SubscriptionBenefitConsumingPhase, SubscriptionBenefitValueType, SubscriptionBenefitReversalPolicy } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { newSubscriptionReference } from "@/lib/subscriptions/subscription-plan.service";
import { enforceSubscriptionMutation, readSubscriptionJson, subscriptionApiError, subscriptionJson } from "@/lib/subscriptions/api-policy";

const money = z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/);
const version = z.string().trim().regex(/^[A-Za-z0-9._:-]{3,100}$/);
const benefitSchema = z.object({
  benefitType: z.nativeEnum(SubscriptionBenefitType), valueType: z.nativeEnum(SubscriptionBenefitValueType),
  amount: money.nullish(), quantity: z.number().int().min(1).max(100000).nullish(), usageCap: z.number().int().min(1).max(100000).nullish(),
  permittedConsumingPhase: z.nativeEnum(SubscriptionBenefitConsumingPhase), reversalPolicy: z.nativeEnum(SubscriptionBenefitReversalPolicy).default("RELEASE_UNCONSUMED"), sourceVersion: version.default("v1"),
}).strict().superRefine((b, ctx) => {
  const validValue = b.valueType === "MONEY" || b.valueType === "PERCENTAGE" ? b.amount != null && Number(b.amount) > 0 && (b.valueType !== "PERCENTAGE" || Number(b.amount) <= 100) && b.quantity == null : b.valueType === "QUANTITY" ? b.quantity != null && b.amount == null : b.valueType === "BOOLEAN" && b.amount == null && b.quantity == null;
  if ((b.benefitType === "STORE_CATALOG_QUOTA" && (b.valueType !== "QUANTITY" || b.permittedConsumingPhase !== "STORE_OPERATIONS")) ||
      (b.benefitType === "STORE_ORDER_QUOTA" && (b.valueType !== "QUANTITY" || b.permittedConsumingPhase !== "CHECKOUT_REVIEW"))) {
    ctx.addIssue({ code: "custom", message: "Merchant quotas require a quantity and their dedicated consuming phase." });
  }
  if (!validValue) ctx.addIssue({ code: "custom", message: "Benefit value does not match its type." });
});
const planSchema = z.object({
  programId: z.string().min(1).max(100), displayName: z.string().trim().min(3).max(100), shortDescription: z.string().trim().min(3).max(300),
  fullDescription: z.string().trim().min(10).max(6000), priceAmount: money.refine(v => Number(v) > 0), taxTreatment: z.enum(["INCLUDED", "NONE"]),
  includedTaxAmount: money.nullish(), cancellationPolicyVersion: version, renewalPolicyVersion: version, dunningPolicyVersion: version,
  entitlementPolicyVersion: version, legalDocumentVersion: version, benefits: z.array(benefitSchema).min(1).max(12),
}).strict().superRefine((p, ctx) => {
  const tax = Number(p.includedTaxAmount ?? 0);
  if (tax > Number(p.priceAmount) || (p.taxTreatment === "NONE" && tax !== 0) || (p.taxTreatment === "INCLUDED" && p.includedTaxAmount == null)) ctx.addIssue({ code: "custom", message: "Included tax must match the plan price." });
});
export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.SUBSCRIPTION_PLANS_READ, { request }); if (auth.response) return auth.response;
  try { return subscriptionJson({ plans: await prisma.subscriptionPlanVersion.findMany({ include: { program: { select: { publicReference: true, code: true } }, benefits: true }, orderBy: { createdAt: "desc" }, take: 200 }) }); } catch (error) { return subscriptionApiError(error); }
}
export async function POST(request: NextRequest) {
  const limited = await enforceSubscriptionMutation(request); if (limited) return limited;
  const auth = await requireAdminApiPermission(PERMISSIONS.SUBSCRIPTION_PLANS_CREATE, { request }); if (auth.response) return auth.response;
  try {
    const body = planSchema.safeParse(await readSubscriptionJson(request, 18000));
    if (!body.success) return subscriptionJson({ error: "Check the programme, pricing, tax, policy versions, and benefit values." }, 422);
    const { benefits, ...draft } = body.data;
    const plan = await prisma.$transaction(async tx => {
      const program = await tx.subscriptionProgram.findUnique({ where: { id: draft.programId } });
      if (!program || program.status === "RETIRED") return null;
      if (benefits.some(b => (b.benefitType.startsWith("STORE_") && program.subjectType !== "STORE") || (b.benefitType === "CUSTOMER_SUPPORT_TIER" && program.subjectType !== "CUSTOMER"))) return null;
      const latest = await tx.subscriptionPlanVersion.findFirst({ where: { programId: program.id }, orderBy: { versionNumber: "desc" }, select: { versionNumber: true } });
      const result = await tx.subscriptionPlanVersion.create({ data: { ...draft, publicReference: newSubscriptionReference("subplan"), versionNumber: (latest?.versionNumber ?? 0) + 1, status: "DRAFT", currency: "ZAR", billingInterval: "MONTH", billingIntervalCount: 1, contractTermType: "ROLLING_MONTH_TO_MONTH", benefits: { create: benefits.map(b => ({ ...b, publicReference: newSubscriptionReference("subbenefit"), subjectType: program.subjectType, period: "BILLING_CYCLE", stackingPolicy: "NO_PROMOTION_STACKING" })) } } });
      await tx.subscriptionPlanVersionStatusHistory.create({ data: { planVersionId: result.id, toStatus: "DRAFT", actorUserId: auth.user.id, operationId: "draft:" + result.publicReference } });
      return result;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!plan) return subscriptionJson({ error: "Programme or benefit scope is incompatible." }, 422);
    return subscriptionJson({ plan }, 201);
  } catch (error) { return subscriptionApiError(error); }
}
