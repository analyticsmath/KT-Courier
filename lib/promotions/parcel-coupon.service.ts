import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PlatformError } from "@/lib/client-platform/contracts";
import { roundMoney } from "@/lib/pricing/money";
import type { PricingCalculationResult } from "@/lib/pricing/types";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import { assertPromotionsProductionReady } from "./production-lock";
import { computeCodeHmac, normalizePromotionCode } from "./promotion-code-policy";
import { lockCampaignVersions, lockCodes, lockBudgets } from "./promotion-repositories";
import { recordBudgetMovement } from "./promotion-budget.service";
import { applyParcelCouponCalculation, parcelCouponDiscount } from "./parcel-coupon-policy";

const snapshotSchema = z.object({
  customerUserId: z.string().min(1), campaignVersionId: z.string().min(1), codeId: z.string().min(1),
  originalSubtotal: z.string().regex(/^\d+\.\d{2}$/), discount: z.string().regex(/^\d+\.\d{2}$/),
}).strict();
type Snapshot = z.infer<typeof snapshotSchema>;
const codeInclude = { campaignVersion: { include: { campaign: true, budget: true, targets: true, eligibility: true, allowlist: true } } } as const;
type Code = Prisma.PromotionCodeGetPayload<{ include: typeof codeInclude }>;
type Client = Prisma.TransactionClient;

function unavailable(): never {
  throw new PlatformError("PARCEL_COUPON_UNAVAILABLE", "This coupon is unavailable for this parcel or customer. Remove it or request a new quote.", 409);
}

function couponSnapshot(metadata: unknown): Snapshot | null {
  if (!metadata || typeof metadata !== "object" || !("parcelCoupon" in metadata)) return null;
  const parsed = snapshotSchema.safeParse(metadata.parcelCoupon);
  if (!parsed.success) unavailable();
  return parsed.data;
}

function eligible(code: Code, customerUserId: string, now: Date) {
  const v = code.campaignVersion;
  return code.status === "ACTIVE" && (!code.startsAt || code.startsAt <= now) && (!code.expiresAt || code.expiresAt > now)
    && (!code.restrictedCustomerUserId || code.restrictedCustomerUserId === customerUserId)
    && v.status === "ACTIVE" && v.campaign.status === "ACTIVE" && v.campaign.ownerType === "PLATFORM"
    && v.applicationMethod === "COUPON_CODE" && v.currency === "ZAR" && v.startsAt <= now && v.endsAt > now
    && v.targets.some(t => t.targetType === "ALL_ELIGIBLE_PARCEL_DELIVERIES" && t.targetMode === "INCLUDE" && t.targetReference === "*")
    && !v.targets.some(t => t.targetMode === "EXCLUDE" || ["DELIVERY_REGION", "DELIVERY_SERVICE_TYPE", "STORE", "VARIANT"].includes(t.targetType))
    && v.eligibility.every(r => ["ALL_CUSTOMERS", "AUTHENTICATED_CUSTOMERS", "SPECIFIC_CUSTOMER_ALLOWLIST"].includes(r.rule))
    && (!v.eligibility.some(r => r.rule === "SPECIFIC_CUSTOMER_ALLOWLIST") || v.allowlist.length > 0)
    && (!v.allowlist.length || v.allowlist.some(a => a.customerUserId === customerUserId))
    && v.budget?.status === "ACTIVE" && v.budget.currency === "ZAR" && !v.budget.dailyLimit;
}

/** Counts all committed uses and live holds across the two commerce channels. */
async function checkLimits(tx: Client, code: Code, customerUserId: string, discount: Prisma.Decimal) {
  const v = code.campaignVersion;
  const budget = v.budget;
  if (!budget || budget.approvedAmount.minus(budget.reservedAmount).minus(budget.committedAmount).plus(budget.releasedAmount).plus(budget.reversedAmount).lt(discount)) unavailable();
  const limits = [
    { max: v.maximumRedemptionsGlobal, where: { campaignVersionId: v.id } },
    { max: v.maximumRedemptionsPerCustomer, where: { campaignVersionId: v.id, customerUserId } },
    { max: code.maximumRedemptions, where: { promotionCodeId: code.id } },
    { max: code.maximumRedemptionsPerCustomer, where: { promotionCodeId: code.id, customerUserId } },
  ];
  for (const { max, where } of limits) {
    if (max === null) continue;
    const [used, held] = await Promise.all([
      tx.promotionRedemption.count({ where }),
      tx.promotionReservation.count({ where: { ...where, status: "RESERVED" } }),
    ]);
    if (used + held >= max) unavailable();
  }
}

export async function quoteParcelCoupon(rawCode: string, customerUserId: string, calculation: PricingCalculationResult) {
  try { assertPromotionsProductionReady("CODE_VALIDATE"); } catch { unavailable(); }
  const key = process.env.PROMOTION_CODE_HMAC_KEY;
  if (!key || key.length < 32) unavailable();
  const [code, customer] = await Promise.all([
    prisma.promotionCode.findUnique({ where: { codeHmac: computeCodeHmac(normalizePromotionCode(rawCode), key) }, include: codeInclude }),
    prisma.user.findFirst({ where: { id: customerUserId, status: "ACTIVE", role: "CUSTOMER", isQaAcceptance: false }, select: { id: true } }),
  ]);
  if (!customer || !code || !eligible(code, customerUserId, new Date())) unavailable();
  const discount = parcelCouponDiscount(calculation.subtotal, code.campaignVersion);
  if (!discount) unavailable();
  await checkLimits(prisma, code, customerUserId, discount);
  return {
    calculation: applyParcelCouponCalculation(calculation, discount),
    snapshot: { customerUserId, campaignVersionId: code.campaignVersionId, codeId: code.id, originalSubtotal: calculation.subtotal.toFixed(2), discount: discount.toFixed(2) } satisfies Snapshot,
  };
}

export function getParcelCouponSnapshot(metadata: unknown) { return couponSnapshot(metadata); }
const hash = (s: Snapshot) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

export async function reserveParcelCouponInTx(tx: Client, args: {
  orderId: string; customerUserId: string | null; paymentDueAt: Date | null; qa: boolean;
  quote: { metadata: unknown; subtotal: Prisma.Decimal; total: Prisma.Decimal; taxAmount: Prisma.Decimal; taxRate: Prisma.Decimal; lineItems: { code: string; amount: Prisma.Decimal }[] };
}) {
  const s = couponSnapshot(args.quote.metadata);
  if (!s) return;
  try { assertPromotionsProductionReady("RESERVATION"); } catch { unavailable(); }
  if (!args.customerUserId || args.customerUserId !== s.customerUserId || args.qa || !args.paymentDueAt) unavailable();
  await lockCampaignVersions([s.campaignVersionId], tx);
  await lockCodes([s.codeId], tx);
  let code = await tx.promotionCode.findUnique({ where: { id: s.codeId }, include: codeInclude });
  if (!code || code.campaignVersionId !== s.campaignVersionId || !code.campaignVersion.budget) unavailable();
  await lockBudgets([code.campaignVersion.budget.id], tx);
  code = await tx.promotionCode.findUnique({ where: { id: s.codeId }, include: codeInclude });
  if (!code || !eligible(code, s.customerUserId, new Date()) || !code.campaignVersion.budget) unavailable();
  const discount = parcelCouponDiscount(new Prisma.Decimal(s.originalSubtotal), code.campaignVersion);
  const couponLines = args.quote.lineItems.filter(l => l.code === "COUPON_DISCOUNT");
  if (!discount || !discount.eq(s.discount) || !new Prisma.Decimal(s.originalSubtotal).minus(discount).eq(args.quote.subtotal)
      || couponLines.length !== 1 || !couponLines[0].amount.eq(discount.negated())
      || !roundMoney(args.quote.subtotal.mul(args.quote.taxRate)).eq(args.quote.taxAmount)
      || !args.quote.subtotal.plus(args.quote.taxAmount).eq(args.quote.total)) unavailable();
  await checkLimits(tx, code, s.customerUserId, discount);
  const checkoutId = `PARCEL:${args.orderId}`;
  await tx.promotionReservation.create({ data: {
    publicReference: `PR_${randomUUID()}`, campaignVersionId: s.campaignVersionId, promotionCodeId: s.codeId, checkoutId,
    checkoutReviewVersion: 1, customerUserId: s.customerUserId, reservedDiscountAmount: discount,
    expiresAt: args.paymentDueAt, allocationEvidence: { type: "PARCEL_FARE_DISCOUNT", originalSubtotal: s.originalSubtotal, discount: s.discount },
    operationId: `parcel-reserve:${args.orderId}`, requestHash: hash(s),
  } });
  await recordBudgetMovement({ budgetId: code.campaignVersion.budget.id, campaignVersionId: s.campaignVersionId, movementType: "RESERVE", amount: discount, operationId: `parcel-reserve:${args.orderId}`, requestHash: hash(s), checkoutId }, tx);
}

/** Called within the same order transaction as verified acceptance or cancellation. */
export async function settleParcelCouponInTx(tx: Client, order: { id: string; customerId: string | null; pricingSnapshot: unknown }, status: "CONFIRMED" | "CANCELLED" | "FAILED") {
  const s = couponSnapshot(order.pricingSnapshot);
  if (!s) return;
  if (order.customerId !== s.customerUserId) throw new Error("Parcel coupon ownership mismatch.");
  await lockCampaignVersions([s.campaignVersionId], tx);
  await lockCodes([s.codeId], tx);
  const budget = await tx.promotionBudget.findUniqueOrThrow({ where: { campaignVersionId: s.campaignVersionId } });
  await lockBudgets([budget.id], tx);
  const checkoutId = `PARCEL:${order.id}`;
  const reservation = await tx.promotionReservation.findUniqueOrThrow({ where: { operationId_campaignVersionId: { operationId: `parcel-reserve:${order.id}`, campaignVersionId: s.campaignVersionId } } });
  if (reservation.checkoutId !== checkoutId || reservation.customerUserId !== s.customerUserId || reservation.promotionCodeId !== s.codeId || reservation.requestHash !== hash(s) || !reservation.reservedDiscountAmount.eq(s.discount)) throw new Error("Parcel coupon reservation mismatch.");
  if (status === "CONFIRMED") {
    if (reservation.status === "COMMITTED") {
      const previous = await tx.promotionRedemption.findUnique({ where: { reservationId: reservation.id } });
      if (!previous || previous.checkoutId !== checkoutId || !previous.discountAmount.eq(s.discount) || previous.requestHash !== hash(s)) throw new Error("Parcel coupon commitment mismatch.");
      return;
    }
    if (reservation.status !== "RESERVED") throw new Error("Parcel coupon was released before acceptance.");
    const redemption = await tx.promotionRedemption.create({ data: {
      publicReference: `PD_${randomUUID()}`, campaignVersionId: s.campaignVersionId, promotionCodeId: s.codeId, reservationId: reservation.id,
      checkoutId, customerUserId: s.customerUserId, discountAmount: reservation.reservedDiscountAmount,
      operationId: `parcel-commit:${order.id}`, requestHash: hash(s),
      allocations: { create: { publicReference: `PA_${randomUUID()}`, lineReference: order.id, allocationType: "PARCEL_FARE_DISCOUNT", eligibleBasis: new Prisma.Decimal(s.originalSubtotal), discountAmount: reservation.reservedDiscountAmount, calculationEvidence: { type: "PARCEL_FARE_DISCOUNT" } } },
    } });
    await recordBudgetMovement({ budgetId: budget.id, campaignVersionId: s.campaignVersionId, movementType: "COMMIT", amount: reservation.reservedDiscountAmount, operationId: `parcel-commit:${order.id}`, requestHash: hash(s), checkoutId, redemptionId: redemption.id }, tx);
    await tx.promotionReservation.update({ where: { id: reservation.id }, data: { status: "COMMITTED" } });
    await recordAdminAlertIntentInTx(tx, { eventType: "COUPON_PROMOTION_REDEEMED", aggregateReference: `promo-redemption:${redemption.id}`, adminPath: "/admin/promotions", title: "Parcel coupon redeemed", summary: `Verified parcel booking redeemed R${s.discount} discount.`, metadata: { orderId: order.id, redemptionPublicReference: redemption.publicReference, discountZar: s.discount } });
  } else if (reservation.status === "RESERVED") {
    await recordBudgetMovement({ budgetId: budget.id, campaignVersionId: s.campaignVersionId, movementType: "RELEASE", amount: reservation.reservedDiscountAmount, operationId: `parcel-release:${order.id}`, requestHash: hash(s), checkoutId }, tx);
    await tx.promotionReservation.update({ where: { id: reservation.id }, data: { status: "RELEASED" } });
  }
}
