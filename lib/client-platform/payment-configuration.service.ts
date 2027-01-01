import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { activeMarketplaceDeliveryMatrix } from "@/lib/marketplace-checkout/delivery-policy";
import { listDeliveryMatrices } from "@/lib/marketplace-checkout/delivery-policy-configuration";
import { validCodDepositShare } from "@/lib/payments/cod-deposit-share";
import { DRIVER_CASH_SETTLEMENT_TIMING } from "@/lib/services/driver-cash-overdue-policy";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { hasPermission } from "@/lib/auth/permissions";
import type { AuthenticatedUser } from "@/types/domain";
import { PROVINCES, PlatformError } from "./contracts";
import { regionBoundaryIssues } from "@/lib/maps/region-boundaries";
import {
  normalizePaymentPolicyOrderType,
  paymentPolicyScope,
  resolvePaymentBreakdown,
} from "@/lib/payments/payment-policy.service";
import { createCashOnDeliveryObligationWithinTransaction } from "@/lib/services/cash-on-delivery.service";
import { BankInstructionsSchema } from "./driver-cash.service";
import { resolveStorePickupSuburb } from "@/lib/marketplace-checkout/store-pickup-selection";
export const PaymentApprovalSchema = z.object({ policyId: z.string().cuid(), expectedVersion: z.number().int().positive(), remittanceVerified: z.literal(true), settlementTiming: z.string().trim().min(5).max(150), approvedPayInFull: z.boolean().optional(), approvedDepositPercent: z.string().refine(validCodDepositShare).optional(), reason: z.string().trim().min(10).max(500) }).strict();
const amount = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/)
  .refine(
    (v) => new Prisma.Decimal(v).gt(0) && new Prisma.Decimal(v).lte(1000000),
  );
export const PaymentConfigurationSchema = z
  .object({
    storeId: z.string().cuid().nullable(),
    businessModuleId: z.string().cuid().nullable().optional(),
    deliveryServiceId: z
      .string()
      .regex(/^(?:CLIENT_[A-Z0-9_]{2,40}|MARKETPLACE_MATRIX)$/)
      .nullable(),
    provinces: z
      .array(z.enum(PROVINCES))
      .min(1)
      .max(9)
      .refine((v) => new Set(v).size === v.length)
      .nullable(),
    regionId: z.string().cuid().nullable(),
    orderId: z.string().cuid().nullable(),
    orderType: z.enum(["PARCEL_DOCUMENT", "STORE_MARKETPLACE"]).nullable().optional(),
    mode: z.enum(["DIGITAL", "DEPOSIT_PLUS_COD"]),
    payInFullWhenCashEligible: z.boolean().optional(),
    depositPercent: z
      .string()
      .refine(validCodDepositShare, "Use a positive online share below 100%, with at most four fraction decimals.")
      .nullable(),
    maximumCodAmount: amount.nullable(),
    active: z.boolean(),
    effectiveFrom: z.string().datetime({ offset: true }).optional(),
    effectiveTo: z.string().datetime({ offset: true }).nullable().optional(),
    expectedVersion: z.number().int().nonnegative(),
    reason: z.string().trim().min(10).max(500),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.effectiveFrom && v.effectiveTo && new Date(v.effectiveTo) <= new Date(v.effectiveFrom))
      c.addIssue({ code: "custom", path: ["effectiveTo"], message: "The end must be later than the start." });
    if (v.payInFullWhenCashEligible === false &&
        (v.mode !== "DEPOSIT_PLUS_COD" || v.orderId || (!v.storeId && !v.businessModuleId))) {
      c.addIssue({ code: "custom", path: ["payInFullWhenCashEligible"], message: "Only a store or module deposit policy for new orders can restrict full online payment." });
    }
    if (v.mode !== "DIGITAL" && !v.maximumCodAmount)
      c.addIssue({ code: "custom", message: "Cash requires a positive cash limit." });
    const isScopedStorelessDeposit =
      v.mode === "DEPOSIT_PLUS_COD" &&
      v.orderType === "PARCEL_DOCUMENT" &&
      validCodDepositShare(v.depositPercent);
    if (v.mode !== "DIGITAL" && !v.storeId && !isScopedStorelessDeposit)
      c.addIssue({ code: "custom", message: "Only a scoped parcel deposit plus driver cash policy is supported without a store." });
    if (v.mode === "DEPOSIT_PLUS_COD" && !v.depositPercent)
      c.addIssue({
        code: "custom",
        message: "Configure the online deposit percentage.",
      });
    if (v.mode !== "DEPOSIT_PLUS_COD" && v.depositPercent)
      c.addIssue({
        code: "custom",
        message: "A deposit percentage applies only to deposit-plus-cash.",
      });
    if (v.deliveryServiceId === "MARKETPLACE_MATRIX" && v.orderType !== "STORE_MARKETPLACE")
      c.addIssue({ code: "custom", path: ["deliveryServiceId"], message: "The fee matrix applies only to marketplace purchases." });
    if (v.orderId && v.orderType === "STORE_MARKETPLACE")
      c.addIssue({ code: "custom", path: ["orderId"], message: "Marketplace payment policies apply to new checkouts, not individual delivery orders." });
    if (v.orderId && !v.storeId)
      c.addIssue({
        code: "custom",
        message: "Order overrides must identify the business.",
      });
    if (v.active && v.mode !== "DIGITAL" && (!v.deliveryServiceId || (!v.regionId && !v.provinces?.length))) c.addIssue({ code: "custom", message: "Active cash requires an explicit service and regional scope." });
  });
async function authorize(u: AuthenticatedUser) {
  if (
    u.status !== "ACTIVE" ||
    !["ADMIN", "SUPER_ADMIN"].includes(u.role) ||
    !(await hasPermission({
      userId: u.id,
      role: u.role,
      permissionKey: "cod_operations.manage",
    }))
  )
    throw new PlatformError(
      "PAYMENT_CONFIGURATION_FORBIDDEN",
      "Cash operations permission is required.",
      403,
    );
}
export async function listPaymentConfigurations(u: AuthenticatedUser) {
  await authorize(u);
  const [policies, stores, services, modules, regions] = await Promise.all([
    prisma.paymentMethodPolicy.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.store.findMany({
      where: {
        status: "ACTIVE",
        ownerUser: { status: "ACTIVE", emailVerifiedAt: { not: null } },
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
      take: 1000,
    }),
    prisma.deliveryServiceDefinition.findMany({
      where: { stableKey: { startsWith: "CLIENT_" }, status: "ACTIVE" },
      select: { stableKey: true, displayName: true },
      distinct: ["stableKey"],
      orderBy: { versionNumber: "desc" },
    }),
    prisma.businessModule.findMany({ where: { archivedAt: null }, select: { id: true, displayName: true }, orderBy: { displayName: "asc" } }),
    prisma.deliveryRegion.findMany({
      where: { active: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const latest = new Map<string, number>();
  for (const p of policies)
    latest.set(
      paymentPolicyScope(p),
      Math.max(latest.get(paymentPolicyScope(p)) ?? 0, p.versionNumber),
    );
  return {
    policies: policies.map((p) => ({
      id: p.id,
      storeId: p.storeId,
      businessModuleId: p.businessModuleId,
      orderType: normalizePaymentPolicyOrderType(p.orderType),
      deliveryServiceId: p.deliveryServiceId,
      provinces: Array.isArray(p.provinceScope)
        ? (p.provinceScope as string[])
        : null,
      regionId: p.regionId,
      orderId: p.orderId,
      mode: p.mode,
      payInFullWhenCashEligible: (p.policyEvidence as { payInFullWhenCashEligible?: boolean } | null)?.payInFullWhenCashEligible !== false,
      depositPercent: p.depositPercent?.toString() ?? null,
      maximumCodAmount: p.maximumCodAmount?.toFixed(2) ?? null,
      active:
        p.status === "ACTIVE" && p.effectiveFrom <= new Date() && (!p.effectiveTo || p.effectiveTo > new Date()),
      scheduled: p.status === "ACTIVE" && p.effectiveFrom > new Date(),
      effectiveFrom: p.effectiveFrom.toISOString(),
      effectiveTo: p.effectiveTo?.toISOString() ?? null,
      expectedVersion: p.versionNumber,
      editable: latest.get(paymentPolicyScope(p)) === p.versionNumber,
      createdAt: p.createdAt.toISOString(),
      approvalRequired: p.mode !== "DIGITAL" && !(p.policyEvidence as { approvedByUserId?: string } | null)?.approvedByUserId,
      authorId: p.createdByUserId,
    })),
    stores,
    services,
    regions,
    modules,
  };
}
export async function savePaymentConfiguration(
  u: AuthenticatedUser,
  input: z.infer<typeof PaymentConfigurationSchema>,
) {
  return saveReviewedPaymentConfiguration(u, input);
}
async function saveReviewedPaymentConfiguration(
  u: AuthenticatedUser,
  input: z.infer<typeof PaymentConfigurationSchema>,
  review?: { authorId: string; policyId: string; settlementTiming: string },
) {
  await authorize(u);
  input = PaymentConfigurationSchema.parse(input);
  const scope = {
    businessModuleId: input.businessModuleId ?? null,
    storeId: input.storeId,
    deliveryServiceId: input.deliveryServiceId,
    // Store-less COD applies only to scoped DEPOSIT_PLUS_COD personal parcel delivery.
    orderType:
      input.orderType ??
      (input.mode === "DEPOSIT_PLUS_COD" && !input.storeId
        ? "PARCEL_DOCUMENT"
        : null),
    provinceScope: input.provinces,
    regionId: input.regionId,
    orderId: input.orderId,
  };
  const key = paymentPolicyScope(scope);
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payment-policy:${key}`}))`;
      if (input.businessModuleId && !await tx.businessModule.findFirst({ where: { id: input.businessModuleId, archivedAt: null }, select: { id: true } })) throw new PlatformError("PAYMENT_MODULE_INVALID", "Select a valid business module.", 422);
      if (input.storeId) {
        const s = await tx.store.findUnique({
          where: { id: input.storeId },
          select: {
            status: true,
            ownerUser: { select: { status: true, emailVerifiedAt: true } },
          },
        });
        if (
          s?.status !== "ACTIVE" ||
          s.ownerUser?.status !== "ACTIVE" ||
          !s.ownerUser.emailVerifiedAt
        )
          throw new PlatformError(
            "COD_BUSINESS_NOT_APPROVED",
            "Select an active approved business with a verified owner.",
            422,
          );
      }
      if (input.deliveryServiceId === "MARKETPLACE_MATRIX") {
        if (input.active && !activeMarketplaceDeliveryMatrix(await listDeliveryMatrices(tx), new Date())) {
          throw new PlatformError("PAYMENT_SERVICE_UNAVAILABLE", "Activate an independently approved marketplace fee matrix first.", 422);
        }
      } else if (
        input.deliveryServiceId &&
        !(await tx.deliveryServiceDefinition.findFirst({
          where: {
            stableKey: input.deliveryServiceId,
            status: "ACTIVE",
            effectiveFrom: { lte: new Date() },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }],
          },
        }))
      )
        throw new PlatformError(
          "PAYMENT_SERVICE_UNAVAILABLE",
          "Select an available service.",
          422,
        );
      if (input.regionId) {
        const selectedRegion = await tx.deliveryRegion.findFirst({
          where: { id: input.regionId, active: true, pricingEnabled: true },
          select: {
            id: true,
            active: true,
            pricingEnabled: true,
            province: true,
            coverageMode: true,
            centerLat: true,
            centerLng: true,
            coverageRadiusKm: true,
            maxDistanceKm: true,
          },
        });
        if (
          !selectedRegion ||
          !selectedRegion.active ||
          selectedRegion.pricingEnabled === false ||
          regionBoundaryIssues(selectedRegion).length > 0 ||
          (input.provinces?.length &&
            !input.provinces.some((province) => province === selectedRegion.province))
        ) {
          throw new PlatformError(
            "PAYMENT_REGION_UNAVAILABLE",
            "Select an active pricing-enabled region with complete boundaries matching the scoped provinces.",
            422,
          );
        }
      }
      if (input.mode !== "DIGITAL" && input.provinces?.length) {
        const candidateRegions = await tx.deliveryRegion.findMany({
          where: { active: true, pricingEnabled: true, province: { in: input.provinces } },
          select: {
            id: true,
            active: true,
            pricingEnabled: true,
            province: true,
            coverageMode: true,
            centerLat: true,
            centerLng: true,
            coverageRadiusKm: true,
            maxDistanceKm: true,
          },
        });
        const usableProvinces = new Set(
          candidateRegions
            .filter(
              (region) =>
                region.active &&
                region.pricingEnabled !== false &&
                regionBoundaryIssues(region).length === 0 &&
                typeof region.province === "string",
            )
            .map((region) => region.province as string),
        );
        if (!input.provinces.every((province) => usableProvinces.has(province))) {
          throw new PlatformError(
            "PAYMENT_REGION_UNAVAILABLE",
            "Each scoped province requires an active pricing-enabled delivery region with complete boundaries.",
            422,
          );
        }
      }
      const existing = (
        await tx.paymentMethodPolicy.findMany({
          where: { storeId: input.storeId },
        })
      ).filter((p) => paymentPolicyScope(p) === key);
      const version = Math.max(0, ...existing.map((p) => p.versionNumber));
      if (version !== input.expectedVersion)
        throw new PlatformError(
          "PAYMENT_CONFIGURATION_CHANGED",
          "Reload before saving this policy scope.",
          409,
        );
      const now = new Date();
      const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : now;
      const effectiveTo = input.effectiveTo ? new Date(input.effectiveTo) : null;
      if (effectiveTo && (effectiveTo <= effectiveFrom || effectiveTo <= now))
        throw new PlatformError("PAYMENT_POLICY_PERIOD_INVALID", "Use a valid, unexpired policy window.", 422);
      const activate = input.active && (input.mode === "DIGITAL" || !!review);
      if (activate && input.orderId && effectiveFrom > now)
        throw new PlatformError("PAYMENT_ORDER_PERIOD_INVALID", "An immediate order override must already be effective.", 422);
      let approvalEvidence: Prisma.InputJsonObject = {};
      if (review) {
        const validCash =
          input.mode === "DEPOSIT_PLUS_COD" &&
          validCodDepositShare(input.depositPercent) &&
          (!input.storeId ? scope.orderType === "PARCEL_DOCUMENT" : true);
        const ownerReview = u.role === "SUPER_ADMIN" && await isActiveSuperAdmin(tx, u.id);
        if ((review.authorId === u.id && !ownerReview) || !validCash || !input.deliveryServiceId || (!input.regionId && !input.provinces?.length)) throw new PlatformError("COD_APPROVAL_INVALID", "Approval requires a valid online deposit share, an explicit service, area and remittance controls.", 422);
        const source = existing.find((p) => p.id === review.policyId && p.versionNumber === input.expectedVersion && p.status === "INACTIVE");
        if (!source || source.createdByUserId !== review.authorId ||
            ((source.policyEvidence as { payInFullWhenCashEligible?: boolean } | null)?.payInFullWhenCashEligible !== false) !== (input.payInFullWhenCashEligible !== false)) throw new PlatformError("COD_APPROVAL_CONFLICT", "Review the latest inactive draft for this scope.", 409);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'client_cash_deposit_bank'}))`;
        const bank = await tx.systemSetting.findUnique({ where: { key: "client_cash_deposit_bank" } });
        const bankAuthor = await tx.adminActivityLog.findFirst({ where: { entityType: "SystemSetting", entityId: "client_cash_deposit_bank" }, orderBy: { createdAt: "desc" }, select: { actorUserId: true } });
        if (!bank || !BankInstructionsSchema.safeParse(bank.value).success || !bankAuthor || bankAuthor.actorUserId === u.id) throw new PlatformError("COD_REMITTANCE_REVIEW_REQUIRED", "Review valid secure remittance instructions authored by a different administrator.", 409);
        approvalEvidence = { ownerApproved: ownerReview && review.authorId === u.id, approvedByUserId: u.id, approvedAt: now.toISOString(), remittanceApproved: true, remittanceUpdatedAt: bank.updatedAt.toISOString(), settlementTiming: review.settlementTiming, sourceDraftId: review.policyId, approvedDepositPercent: new Prisma.Decimal(input.depositPercent!).toString() };
      }
      if (activate || !input.active) {
        const cutoff = activate && effectiveFrom > now ? effectiveFrom : now;
        for (const prior of existing.filter((p) => p.status === "ACTIVE" && (!p.effectiveTo || p.effectiveTo > now))) {
          if (activate && prior.effectiveFrom >= cutoff)
            throw new PlatformError("PAYMENT_POLICY_SCHEDULE_CONFLICT", "Deactivate the existing scheduled policy before replacing its window.", 409);
          // Future replacements close the current window at their start, without
          // withdrawing the current authority early. Cancelling a future policy
          // changes its status without writing an invalid end before its start.
          await tx.paymentMethodPolicy.updateMany({
            where: { id: prior.id, status: "ACTIVE" },
            data: !input.active && prior.effectiveFrom >= now
              ? { status: "SUPERSEDED" }
              : { ...(cutoff <= now ? { status: "SUPERSEDED" } : {}), ...( !prior.effectiveTo || prior.effectiveTo > cutoff ? { effectiveTo: cutoff } : {}) },
          });
        }
      }
      const row = await tx.paymentMethodPolicy.create({
        data: {
          ...scope,
          provinceScope: input.provinces ?? Prisma.DbNull,
          versionNumber: version + 1,
          status: activate ? "ACTIVE" : "INACTIVE",
          mode: input.mode,
          depositPercent: input.depositPercent
            ? new Prisma.Decimal(input.depositPercent)
            : null,
          maximumCodAmount:
            input.mode !== "DIGITAL" && input.maximumCodAmount
              ? new Prisma.Decimal(input.maximumCodAmount)
              : null,
          effectiveFrom,
          effectiveTo,
          createdByUserId: review?.authorId ?? u.id,
          policyEvidence: { reason: input.reason, payInFullWhenCashEligible: input.payInFullWhenCashEligible !== false, actualActorUserId: u.id, activationRequested: input.active, ...approvalEvidence },
        },
      });
      if (input.orderId && activate) {
        await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${input.orderId} FOR UPDATE`;
        const o = await tx.order.findUnique({
          where: { id: input.orderId },
          include: {
            cashOnDelivery: true,
            payments: { select: { id: true } },
            pricingQuote: true,
            pickupAddress: true,
            dropoffAddress: true,
            marketplaceStoreOrderBridge: { select: { id: true } },
          },
        });
        if (!o || o.storeId !== input.storeId)
          throw new PlatformError(
            "PAYMENT_ORDER_NOT_FOUND",
            "Order does not belong to this business.",
            404,
          );
        if (
          o.marketplaceStoreOrderBridge || o.isQaAcceptance || o.custodyEstablishedAt || o.transitStartedAt ||
          !["PENDING", "CONFIRMED", "PICKUP_SCHEDULED"].includes(o.status) ||
          o.payments.length ||
          (o.cashOnDelivery && !o.cashOnDelivery.cashCollected.isZero()) ||
          (o.cashOnDelivery && !o.cashOnDelivery.digitalPaid.isZero()) ||
          !o.pricingQuote ||
          !o.priceEstimate?.equals(o.pricingQuote.total)
        )
          throw new PlatformError(
            "PAYMENT_ORDER_LOCKED",
            "Policy cannot change after payment preparation, collection or pickup.",
            409,
          );
        const rule = o.pricingQuote.ruleSnapshot as {
          serviceKey?: string;
          configurationId?: string;
          businessModuleId?: string;
        };
        const b = await resolvePaymentBreakdown(
          {
            storeId: o.storeId,
            businessModuleId: rule.businessModuleId,
            deliveryServiceId: rule.configurationId,
            deliveryServiceKey: rule.serviceKey,
            orderType: o.deliveryType,
            provinces: [
              o.pickupAddress?.province,
              o.dropoffAddress?.province,
            ].filter((v): v is string => !!v),
            regionId: o.pricingQuote.destinationRegionId,
            originRegionId: o.pricingQuote.originRegionId,
            destinationRegionId: o.pricingQuote.destinationRegionId,
            originLocality: { city: o.pickupAddress?.city, suburb: resolveStorePickupSuburb(o.pickupAddress), province: o.pickupAddress?.province },
            destinationLocality: { city: o.dropoffAddress?.city, suburb: resolveStorePickupSuburb(o.dropoffAddress), province: o.dropoffAddress?.province },
            orderId: o.id,
            authoritativeTotal: o.pricingQuote.total.toFixed(2),
          },
          tx,
        );
        if (b.policyId !== row.id)
          throw new PlatformError(
            "PAYMENT_ORDER_SCOPE_MISMATCH",
            "The new policy does not match this order's service, area or order type.",
            422,
          );
        const snapshot = o.pricingSnapshot;
        if (
          !snapshot ||
          typeof snapshot !== "object" ||
          Array.isArray(snapshot)
        )
          throw new PlatformError(
            "PAYMENT_ORDER_LOCKED",
            "Pricing evidence is incomplete.",
            409,
          );
        await tx.order.update({
          where: { id: o.id },
          data: {
            pricingSnapshot: {
              ...snapshot,
              paymentPolicy: {
                ...b.policyEvidence,
                digitalRequired: b.digitalRequired,
                cashRequired: b.cashRequired,
              },
            },
          },
        });
        if (b.mode === "DIGITAL_ONLY") {
          if (o.cashOnDelivery)
            await tx.cashOnDelivery.delete({
              where: { id: o.cashOnDelivery.id },
            });
        } else if (o.cashOnDelivery)
          await tx.cashOnDelivery.update({
            where: { id: o.cashOnDelivery.id },
            data: {
              policyMode: b.mode,
              authoritativePayable: new Prisma.Decimal(b.authoritativeTotal),
              digitalRequired: new Prisma.Decimal(b.digitalRequired),
              cashObligation: new Prisma.Decimal(b.cashRequired),
              status: "PENDING",
              version: { increment: 1 },
              events: {
                create: {
                  operationId: `policy:${row.id}`,
                  requestHash: row.id,
                  eventType: "COMMITTED",
                  actorUserId: u.id,
                  safeEvidence: { ...b.policyEvidence, reason: input.reason },
                },
              },
            },
          });
        else
          await createCashOnDeliveryObligationWithinTransaction(tx, {
            orderId: o.id,
            policyMode: b.mode,
            authoritativePayable: b.authoritativeTotal,
            digitalRequired: b.digitalRequired,
            policyEvidence: b.policyEvidence,
          });
      }
      await tx.adminActivityLog.create({
        data: {
          actorUserId: u.id,
          action: "UPDATE",
          entityType: "PaymentMethodPolicy",
          entityId: row.id,
          message:
            input.orderId && activate
              ? "Unpaid order payment policy updated"
              : "Scoped payment policy version saved",
          metadata: {
            reason: input.reason,
            storeId: input.storeId,
            orderId: input.orderId,
            version: version + 1,
            mode: input.mode,
            payInFullWhenCashEligible: input.payInFullWhenCashEligible !== false,
            active: activate,
            effectiveFrom: effectiveFrom.toISOString(),
            effectiveTo: effectiveTo?.toISOString() ?? null,
          },
        },
      });
      return { id: row.id, version: version + 1 };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function approvePaymentConfiguration(u: AuthenticatedUser, input: z.infer<typeof PaymentApprovalSchema>) {
  await authorize(u);
  const data = PaymentApprovalSchema.parse(input);
  const draft = await prisma.paymentMethodPolicy.findUnique({ where: { id: data.policyId } });
  if (!draft || draft.versionNumber !== data.expectedVersion || draft.status !== "INACTIVE" || !draft.createdByUserId) throw new PlatformError("COD_APPROVAL_CONFLICT", "Review the latest inactive draft.", 409);
  if (draft.mode === "FULL_COD") {
    throw new PlatformError(
      "PAYMENT_POLICY_DISCONTINUED",
      "100% cash on delivery is retired and cannot be activated.",
      422,
    );
  }
  const payInFullWhenCashEligible = (draft.policyEvidence as { payInFullWhenCashEligible?: boolean } | null)?.payInFullWhenCashEligible !== false;
  if (payInFullWhenCashEligible !== (data.approvedPayInFull ?? true)) {
    throw new PlatformError("COD_METHOD_REVIEW_REQUIRED", "Confirm the full online payment setting shown on this draft.", 422);
  }
  if (draft.mode === "DEPOSIT_PLUS_COD" && (!validCodDepositShare(draft.depositPercent) ||
      (data.approvedDepositPercent === undefined ? !draft.depositPercent?.eq("0.5") : !draft.depositPercent?.eq(data.approvedDepositPercent)))) {
    throw new PlatformError("COD_DEPOSIT_REVIEW_REQUIRED", "Independently confirm the exact online deposit share of this draft.", 422);
  }
  if (draft.createdByUserId === u.id && u.role !== "SUPER_ADMIN") throw new PlatformError("COD_INDEPENDENT_REVIEW_REQUIRED", "A different authorized administrator must approve this policy.", 403);
  if (draft.mode === "DEPOSIT_PLUS_COD" && data.settlementTiming !== DRIVER_CASH_SETTLEMENT_TIMING) {
    throw new PlatformError("COD_SETTLEMENT_TIMING_MISMATCH", "Review the collection-day midnight SAST deadline before approval.", 422);
  }
  const orderType = normalizePaymentPolicyOrderType(draft.orderType);
  if (orderType !== null && orderType !== "PARCEL_DOCUMENT" && orderType !== "STORE_MARKETPLACE") {
    throw new PlatformError("PAYMENT_POLICY_SCOPE_INVALID", "Review and replace the unsupported historical order scope before activation.", 422);
  }
  return saveReviewedPaymentConfiguration(u, {
    businessModuleId: draft.businessModuleId, storeId: draft.storeId, deliveryServiceId: draft.deliveryServiceId, provinces: Array.isArray(draft.provinceScope) ? draft.provinceScope as z.infer<typeof PaymentConfigurationSchema>["provinces"] : null,
    regionId: draft.regionId, orderId: draft.orderId, orderType, mode: draft.mode, payInFullWhenCashEligible,
    depositPercent: draft.depositPercent?.toString() ?? null, maximumCodAmount: draft.maximumCodAmount?.toFixed(2) ?? null,
    active: true, expectedVersion: data.expectedVersion, reason: data.reason,
    effectiveFrom: draft.effectiveFrom.toISOString(), effectiveTo: draft.effectiveTo?.toISOString() ?? null,
  }, { authorId: draft.createdByUserId, policyId: draft.id, settlementTiming: data.settlementTiming });
}
