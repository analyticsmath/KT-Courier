import { personalCodPolicies } from "@/lib/runtime/digital-checkout";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import { readGovernedCommercialLaunchScope, readGovernedCommerceControlState } from "@/lib/governance/commercial-scope";
import { ModuleCommercialPolicySchema } from "@/lib/commercial/module-price-policy";
import { reviewedCodDepositShare } from "@/lib/payments/cod-deposit-share";
import { DRIVER_CASH_SETTLEMENT_TIMING } from "@/lib/services/driver-cash-overdue-policy";
import { Prisma, type PaymentMethodPolicy } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { BankInstructionsSchema } from "@/lib/client-platform/driver-cash.service";
import {
  HIGH_RISK_REGION_IDS_SETTING_KEY,
  hasHighRiskRegion,
  parseHighRiskRegionIds,
} from "@/lib/settings/high-risk-region-policy";
import {
  evaluateLocalityCashRisk, parseHighRiskAreas,
  type MappedCashLocality,
} from "@/lib/settings/high-risk-area-policy";
export type PaymentPolicyContext = Readonly<{
  businessModuleId?: string | null;
  storeId?: string | null;
  deliveryServiceId?: string | null;
  deliveryServiceKey?: string | null;
  orderType?: string | null;
  provinces?: readonly string[];
  regionId?: string | null;
  originRegionId?: string | null;
  destinationRegionId?: string | null;
  originLocality?: MappedCashLocality | null;
  destinationLocality?: MappedCashLocality | null;
  orderId?: string | null;
}>;
export class PaymentPolicyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
type PolicyDb = Pick<Prisma.TransactionClient, "paymentMethodPolicy" | "store"> & Partial<Pick<Prisma.TransactionClient, "systemSetting" | "businessModule">>;
/** Historical marketplace policies used STORE. Keep one versioned scope so
 * old rows are neither orphaned nor allowed to conflict silently. */
export function normalizePaymentPolicyOrderType(orderType: string | null | undefined): string | null {
  return orderType === "STORE" ? "STORE_MARKETPLACE" : orderType ?? null;
}
export function paymentPolicyScope(
  p: Pick<
    PaymentMethodPolicy,
    | "businessModuleId"
    | "storeId"
    | "deliveryServiceId"
    | "orderType"
    | "provinceScope"
    | "regionId"
    | "orderId"
  >,
) {
  return JSON.stringify([
    p.businessModuleId ?? null,
    p.storeId ?? null,
    p.deliveryServiceId ?? null,
    normalizePaymentPolicyOrderType(p.orderType),
    Array.isArray(p.provinceScope)
      ? [...p.provinceScope].sort()
      : (p.provinceScope ?? null),
    p.regionId ?? null,
    p.orderId ?? null,
  ]);
}
function specificity(p: PaymentMethodPolicy) {
  return (
    (p.orderId ? 100 : 0) +
    [
      p.businessModuleId,
      p.storeId,
      p.deliveryServiceId,
      p.orderType,
      p.provinceScope,
      p.regionId,
    ].filter(Boolean).length
  );
}
function compatible(p: PaymentMethodPolicy, c: PaymentPolicyContext) {
  if (
    p.provinceScope != null &&
    (!Array.isArray(p.provinceScope) ||
      !p.provinceScope.length ||
      !c.provinces?.length ||
      !c.provinces.every((v) => (p.provinceScope as unknown[]).includes(v)))
  )
    return false;
  return (
    (!p.businessModuleId || p.businessModuleId === c.businessModuleId) &&
    (!p.storeId || p.storeId === c.storeId) &&
    (!p.deliveryServiceId ||
      [c.deliveryServiceId, c.deliveryServiceKey].includes(
        p.deliveryServiceId,
      )) &&
    (!p.orderType || normalizePaymentPolicyOrderType(p.orderType) === normalizePaymentPolicyOrderType(c.orderType)) &&
    (!p.regionId || p.regionId === c.regionId) &&
    (!p.orderId || p.orderId === c.orderId)
  );
}
export async function resolvePaymentPolicy(
  context: PaymentPolicyContext,
  now = new Date(),
  db: PolicyDb = prisma,
) {
  const candidates = await db.paymentMethodPolicy.findMany({
    where: {
      status: "ACTIVE",
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
    },
  });
  const current = new Map<string, PaymentMethodPolicy>();
  for (const p of candidates.filter((p) => compatible(p, context))) {
    const key = paymentPolicyScope(p),
      prior = current.get(key);
    if (prior?.versionNumber === p.versionNumber)
      throw new PaymentPolicyError(
        "PAYMENT_POLICY_CONFLICT",
        "Duplicate policy versions require review.",
      );
    if (!prior || p.versionNumber > prior.versionNumber) current.set(key, p);
  }
  const sorted = [...current.values()].sort(
      (a, b) => specificity(b) - specificity(a),
    ),
    p = sorted[0];
  if (!p)
    throw new PaymentPolicyError(
      "PAYMENT_POLICY_NOT_CONFIGURED",
      "No active payment policy matches this order.",
    );
  if (sorted[1] && specificity(sorted[1]) === specificity(p))
    throw new PaymentPolicyError(
      "PAYMENT_POLICY_CONFLICT",
      "Overlapping payment policies require review.",
    );
  return p;
}
export async function resolvePaymentBreakdown(
  input: PaymentPolicyContext & {
    authoritativeTotal: string;
    digitalAlreadyPaid?: string;
    newCustomerCheckout?: boolean;
    now?: Date;
  },
  db: PolicyDb = prisma,
) {
  const total = new Prisma.Decimal(input.authoritativeTotal),
    paid = new Prisma.Decimal(input.digitalAlreadyPaid ?? 0);
  if (
    !total.isFinite() ||
    !paid.isFinite() ||
    total.isNegative() ||
    paid.isNegative() ||
    total.decimalPlaces() > 2 ||
    paid.decimalPlaces() > 2 ||
    paid.gt(total)
  )
    throw new PaymentPolicyError(
      "PAYMENT_METHOD_NOT_ALLOWED",
      "Authoritative payment amounts are invalid.",
    );
  const p = await resolvePaymentPolicy(input, input.now, db),
    mode = p.mode === "DIGITAL" ? "DIGITAL_ONLY" : p.mode;
  let highRiskRegionIds: string[] = [];
  let highRiskAreaIds: readonly string[] = [];
  let highRiskAreaReviewRequired = false;
  let moduleLimit: { businessModuleId: string; maximumCodOrderZar: string; moduleUpdatedAt: string } | undefined;
  if (mode !== "DIGITAL_ONLY") {
    // This scope comes from the service or basket even if the winning
    // payment policy is shared across modules. Never cap only the deposit.
    if (input.businessModuleId) {
      const current = await db.businessModule?.findFirst({
        where: { id: input.businessModuleId, enabled: true, publicEnabled: true, archivedAt: null },
        select: { commercialPolicy: true, updatedAt: true },
      });
      const policy = ModuleCommercialPolicySchema.nullable().safeParse(current?.commercialPolicy);
      if (!current || !policy.success) throw new PaymentPolicyError("PAYMENT_POLICY_NOT_CONFIGURED", "Cash requires a valid active business module.");
      const limit = policy.data?.maximumCodOrderZar;
      if (limit != null) {
        const maximum = new Prisma.Decimal(limit);
        if (maximum.isZero() || total.gt(maximum)) {
          throw new PaymentPolicyError("COD_LIMIT_EXCEEDED", "The full order exceeds this module's cash-on-delivery limit.");
        }
        moduleLimit = { businessModuleId: input.businessModuleId, maximumCodOrderZar: maximum.toFixed(2), moduleUpdatedAt: current.updatedAt.toISOString() };
      }
    }
    const setting = await db.systemSetting?.findUnique({
      where: { key: HIGH_RISK_REGION_IDS_SETTING_KEY },
      select: { type: true, value: true },
    });
    if (setting) {
      const parsed = setting.type === "JSON" ? parseHighRiskRegionIds(setting.value) : null;
      if (!parsed) throw new PaymentPolicyError("HIGH_RISK_POLICY_UNAVAILABLE", "Cash payment is temporarily unavailable because area-risk settings could not be verified.");
      highRiskRegionIds = parsed;
    }
    if (hasHighRiskRegion(input.originRegionId, input.destinationRegionId ?? input.regionId, highRiskRegionIds)) {
      throw new PaymentPolicyError("HIGH_RISK_CASH_RESTRICTED", "Cash payment is unavailable when the pickup or drop-off area is marked high risk.");
    }
    const areaSetting = await db.systemSetting?.findUnique({
      where: { key: "delivery.high_risk_areas" },
      select: { type: true, value: true },
    });
    const production = process.env.NODE_ENV === "production" && process.env.KT_RUNTIME_ENV !== "e2e";
    if (production && (!areaSetting || !input.originLocality || !input.destinationLocality)) {
      throw new PaymentPolicyError("HIGH_RISK_POLICY_UNAVAILABLE", "Cash is unavailable until both mapped localities and the active high-risk policy are verified.");
    }
    if (areaSetting) {
      const areas = areaSetting.type === "JSON" ? parseHighRiskAreas(areaSetting.value) : null;
      if (!areas) throw new PaymentPolicyError("HIGH_RISK_POLICY_UNAVAILABLE", "Cash is unavailable because area-risk configuration is invalid.");
      // A named suburb must be matched against the approved city and province,
      // not a guessed province-wide risk flag or substring match.
      const risk = evaluateLocalityCashRisk(input.originLocality, input.destinationLocality, areas);
      highRiskAreaIds = risk.matchedAreaIds;
      highRiskAreaReviewRequired = risk.reviewRequired;
      if (risk.restrictCash) {
        throw new PaymentPolicyError(
          risk.reviewRequired ? "HIGH_RISK_POLICY_UNAVAILABLE" : "HIGH_RISK_CASH_RESTRICTED",
          "Cash payment is unavailable for a named high-risk area or an unverified collection/delivery locality.",
        );
      }
    }
  }
  if (mode !== "DIGITAL_ONLY") {
    // A personal courier booking has no store. Approved store-less cash
    // policies are strictly scoped parcel deposit policies. Never treat an
    // unscoped marketplace rule as cash authority.
    const personalParcelCod =
      input.orderType === "PARCEL_DOCUMENT" &&
      p.orderType === "PARCEL_DOCUMENT" &&
      !input.storeId &&
      !p.storeId &&
      !!p.deliveryServiceId &&
      (!!p.regionId || (Array.isArray(p.provinceScope) && p.provinceScope.length > 0)) &&
      (mode === "FULL_COD" ||
        (mode === "DEPOSIT_PLUS_COD" && reviewedCodDepositShare(p.depositPercent, p.policyEvidence)));
    const production = process.env.NODE_ENV === "production" && process.env.KT_RUNTIME_ENV !== "e2e";
    if (production && input.newCustomerCheckout) {
      // Match fresh admission. A saved cash policy must not force a deposit
      // when the current owner control permits only digital orders.
      const settings = db as Pick<Prisma.TransactionClient, "systemSetting">;
      const control = await readGovernedCommerceControlState({ db: settings });
      if (control.digitalCheckout) {
        const scope = await readGovernedCommercialLaunchScope({ db: settings });
        const approvedPersonal = personalParcelCod && mode === "DEPOSIT_PLUS_COD" && Number(p.depositPercent) === 0.5 &&
          !p.depositAmount && personalCodPolicies(control, scope, process.env).includes(p.id + ":" + p.versionNumber);
        if (scope.readAvailable === false || (control.digitalCheckout.scopeVersion === scope.version && !approvedPersonal))
          throw new PaymentPolicyError("COD_PRODUCTION_APPROVAL_REQUIRED", "This checkout accepts online payment in full.");
      }
    }
    if (production) {
      const evidence = p.policyEvidence as { ownerApproved?: boolean; approvedByUserId?: string; approvedAt?: string; remittanceApproved?: boolean; remittanceUpdatedAt?: string; settlementTiming?: string } | null;
      const approvedCashMode = mode === "DEPOSIT_PLUS_COD"
        ? reviewedCodDepositShare(p.depositPercent, p.policyEvidence) && (!p.storeId ? input.orderType === "PARCEL_DOCUMENT" && p.orderType === "PARCEL_DOCUMENT" : true)
        : mode === "FULL_COD" && input.orderType === "PARCEL_DOCUMENT" && p.orderType === "PARCEL_DOCUMENT" && !p.depositPercent && !p.depositAmount;
      if (!p.deliveryServiceId || (!p.regionId && (!Array.isArray(p.provinceScope) || !p.provinceScope.length)) || !approvedCashMode || !evidence?.approvedByUserId || (evidence.approvedByUserId === p.createdByUserId && evidence.ownerApproved !== true) || !evidence.approvedAt || !evidence.remittanceApproved) {
        throw new PaymentPolicyError("COD_PRODUCTION_APPROVAL_REQUIRED", "Cash requires an independently approved deposit policy with specific service, area and remittance controls.");
      }
      const bank = await db.systemSetting?.findUnique({ where: { key: "client_cash_deposit_bank" }, select: { value: true, updatedAt: true } });
      if (!bank || !BankInstructionsSchema.safeParse(bank.value).success || bank.updatedAt.toISOString() !== evidence.remittanceUpdatedAt || evidence.settlementTiming !== DRIVER_CASH_SETTLEMENT_TIMING) throw new PaymentPolicyError("COD_REMITTANCE_NOT_CONFIGURED", "Approved secure remittance instructions are required before cash checkout. Changed instructions or a different settlement deadline require renewed policy approval.");
    }
    if (!personalParcelCod) {
      if (!input.storeId || p.storeId !== input.storeId)
        throw new PaymentPolicyError(
          "COD_BUSINESS_NOT_APPROVED",
          "Cash requires an explicitly approved business or a scoped parcel-customer policy.",
        );
      const s = await db.store.findUnique({
        where: { id: input.storeId },
        select: {
          status: true,
          ownerUser: { select: { status: true, emailVerifiedAt: true } },
        },
      });
      if (s?.status !== "ACTIVE" || s.ownerUser?.status !== "ACTIVE" || !s.ownerUser.emailVerifiedAt)
        throw new PaymentPolicyError("COD_BUSINESS_NOT_APPROVED", "Cash requires an active approved business with a verified owner.");
    }
  }
  let required = total;
  if (mode === "FULL_COD") {
    throw new PaymentPolicyError(
      "PAYMENT_METHOD_NOT_ALLOWED",
      "100% cash on delivery is retired. Select online payment or the approved online deposit + driver cash method.",
    );
  }
  if (mode === "DEPOSIT_PLUS_COD") {
    if (p.depositAmount != null && p.depositPercent != null)
      throw new PaymentPolicyError(
        "PAYMENT_POLICY_NOT_CONFIGURED",
        "Configure one deposit method.",
      );
    if (p.depositAmount != null) required = p.depositAmount;
    else if (p.depositPercent?.gt(0) && p.depositPercent.lt(1))
      required = total
        .mul(p.depositPercent)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    else
      throw new PaymentPolicyError(
        "PAYMENT_POLICY_NOT_CONFIGURED",
        "Configure a valid deposit split.",
      );
    if (required.lte(0) || required.gte(total))
      throw new PaymentPolicyError(
        "PAYMENT_METHOD_NOT_ALLOWED",
        "This total is not eligible for the deposit split.",
      );
  }
  if (required.isNegative() || required.gt(total) || paid.gt(required))
    throw new PaymentPolicyError(
      "PAYMENT_METHOD_NOT_ALLOWED",
      "The payment split is invalid.",
    );
  const cash = total.sub(required);
  if (
    mode !== "DIGITAL_ONLY" &&
    (!p.maximumCodAmount || p.maximumCodAmount.lte(0))
  )
    throw new PaymentPolicyError(
      "PAYMENT_POLICY_NOT_CONFIGURED",
      "Cash policies require a positive limit.",
    );
  if (mode !== "DIGITAL_ONLY" && cash.gt(p.maximumCodAmount!))
    throw new PaymentPolicyError(
      "COD_LIMIT_EXCEEDED",
      "Required cash exceeds the configured maximum.",
    );
  // Only a valid, available split can narrow a new buyer's choices. Old
  // policies and payments keep their exact evidence and original defaults.
  let restrictFull = mode === "DEPOSIT_PLUS_COD" && Boolean(p.storeId || p.businessModuleId) && !p.orderId &&
    (p.policyEvidence as { payInFullWhenCashEligible?: boolean } | null)?.payInFullWhenCashEligible === false;
  if (restrictFull && process.env.NODE_ENV === "production" && process.env.KT_RUNTIME_ENV !== "e2e") {
    const scope = await readGovernedCommercialLaunchScope({ db: db as Pick<Prisma.TransactionClient, "systemSetting"> });
    restrictFull = isCommercialOperationIncluded("COD") && scope.approved && !scope.excludedCapabilities.includes("COD_DEPOSIT_AND_CASH");
  }
  return Object.freeze({
    mode,
    policyId: p.id,
    policyVersion: p.versionNumber,
    authoritativeTotal: total.toFixed(2),
    digitalRequired: required.toFixed(2),
    digitalPaid: paid.toFixed(2),
    cashRequired: cash.toFixed(2),
    cashOutstanding: cash.toFixed(2),
    policyEvidence: {
      id: p.id,
      version: p.versionNumber,
      mode,
      depositAmount: p.depositAmount?.toFixed(2) ?? null,
      depositPercent: p.depositPercent?.toString() ?? null,
      maximumCodAmount: p.maximumCodAmount?.toFixed(2) ?? null,
      ...(moduleLimit ? { moduleLimit } : {}),
      ...(restrictFull ? { payInFullWhenCashEligible: false as const } : {}),
      originRegionId: input.originRegionId ?? null,
      destinationRegionId: input.destinationRegionId ?? input.regionId ?? null,
      highRiskRegionIdsAtDecision: highRiskRegionIds,
      highRiskAreaIdsAtDecision: [...highRiskAreaIds],
      highRiskAreaReviewRequired,
    },
  });
}
