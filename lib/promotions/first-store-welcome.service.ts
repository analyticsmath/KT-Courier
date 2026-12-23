import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { isActualProductionInstance, promotionsProductionReady } from "@/lib/promotions/production-lock";
import { resolveCommercialLaunchProfile } from "@/lib/runtime/commercial-launch-profile";
import { assertSubsidyAccounts } from "./platform-subsidy-ledger.service";
import { loadCustomerRewardPolicy } from "@/lib/rewards/customer-reward-configuration";
import {
  type CustomerRewardPolicy,
  firstStoreWelcomeDiscount,
} from "@/lib/rewards/customer-reward-policy";

export class WelcomeEligibilityLockUnavailableError extends Error {
  readonly code = "WELCOME_ELIGIBILITY_LOCK_UNAVAILABLE" as const;
  constructor(message = "Customer lock unavailable for welcome eligibility review.") {
    super(message);
    this.name = "WelcomeEligibilityLockUnavailableError";
  }
}

export type FirstStoreWelcomeEligibility = Readonly<{
  eligible: boolean;
  discountAmountZar: string;
  reason?: string;
  customerSignupAt?: Date;
  expiresAt?: Date;
}>;

export type FirstStoreWelcomeDependencies = Readonly<{
  policyLoader?: (db: Prisma.TransactionClient) => Promise<CustomerRewardPolicy>;
  policy?: CustomerRewardPolicy;
  lockAdapter?: (db: Prisma.TransactionClient, userId: string) => Promise<void>;
}>;

export async function checkFirstStoreWelcomeEligibility(
  customerUserId: string,
  merchandiseSubtotalZar: string,
  now: Date = new Date(),
  db: Prisma.TransactionClient = prisma,
  checkoutId?: string,
  dependencies?: FirstStoreWelcomeDependencies,
): Promise<FirstStoreWelcomeEligibility> {
  const promotionReady = promotionsProductionReady(process.env);
  const actualProduction = isActualProductionInstance();
  // A combined digital grant intentionally excludes new promotions. Still
  // evaluate whether the promised welcome benefit would be lost on this order.
  // Do not quietly accept full payment from an otherwise eligible customer.
  const scopedMarketplace = actualProduction && resolveCommercialLaunchProfile() === "MARKETPLACE_DIGITAL_V1";
  if (!promotionReady && !scopedMarketplace) {
    return { eligible: false, discountAmountZar: "0.00", reason: "PROMOTIONS_NOT_ACTIVATED" };
  }

  if (!customerUserId) {
    return { eligible: false, discountAmountZar: "0.00", reason: "GUEST_NOT_ELIGIBLE" };
  }

  if (dependencies?.lockAdapter) {
    await dependencies.lockAdapter(db, customerUserId);
  } else if ("$queryRaw" in db && typeof db.$queryRaw === "function") {
    try {
      await db.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${customerUserId} FOR UPDATE`);
    } catch (error) {
      throw new WelcomeEligibilityLockUnavailableError(
        error instanceof Error ? error.message : "Customer lock unavailable for welcome eligibility review."
      );
    }
  }

  const customer = await db.user.findUnique({
    where: { id: customerUserId },
    select: { id: true, role: true, status: true, createdAt: true, isQaAcceptance: true },
  });

  if (!customer || customer.role !== "CUSTOMER" || customer.status !== "ACTIVE") {
    return { eligible: false, discountAmountZar: "0.00", reason: "CUSTOMER_NOT_ELIGIBLE" };
  }

  if (scopedMarketplace && customer.isQaAcceptance) return { eligible: false, discountAmountZar: "0.00", reason: "PROMOTIONS_NOT_ACTIVATED" };
  let policy: CustomerRewardPolicy;
  try {
    if (dependencies?.policy) {
      policy = dependencies.policy;
    } else if (dependencies?.policyLoader) {
      policy = await dependencies.policyLoader(db);
    } else {
      policy = await loadCustomerRewardPolicy(db);
    }
  } catch {
    return {
      eligible: false,
      discountAmountZar: "0.00",
      reason: actualProduction && !customer.isQaAcceptance ? "WELCOME_OFFER_CONFIGURATION_UNAVAILABLE" : "POLICY_UNAVAILABLE",
    };
  }
  const expiresAt = new Date(customer.createdAt.getTime() + policy.firstStoreValidDays * 86_400_000);
  if (now.getTime() >= expiresAt.getTime()) {
    return {
      eligible: false,
      discountAmountZar: "0.00",
      reason: "WELCOME_OFFER_EXPIRED",
      customerSignupAt: customer.createdAt,
      expiresAt,
    };
  }

  const successfulStoreOrdersBefore = await db.marketplaceOrder.count({
    where: {
      customerUserId,
      isQaAcceptance: Boolean(customer.isQaAcceptance),
      status: { notIn: ["CANCELLED"] },
    },
  });

  const priorWelcomeOfferRedemptions = await db.promotionRedemption.count({
    where: {
      customerUserId,
      status: {
        in: [
          "COMMITTED",
          "PARTIALLY_REVERSED",
          "FULLY_REVERSED",
          "RECONCILIATION_REQUIRED",
        ],
      },
      campaignVersion: {
        campaign: {
          internalCode: "FIRST_STORE_WELCOME",
        },
      },
    },
  });

  // Only the welcome entitlement is exclusive. An unrelated coupon or an
  // expired, never-funded stock hold must not consume this customer's offer.
  // Missing historical review evidence is conservatively held until released.
  const otherDiscountedCheckouts = await db.marketplaceCheckout.findMany({
    where: {
      customerUserId, isQaAcceptance: Boolean(customer.isQaAcceptance),
      promotionDiscount: { gt: 0 },
      status: { in: ["RESERVED", "PAYMENT_PREPARING", "PAYMENT_PENDING", "PAYMENT_CONFIRMED", "COMPLETING", "COMPLETED", "RECONCILIATION_REQUIRED"] },
      ...(checkoutId ? { id: { not: checkoutId } } : {}),
      NOT: { status: "RESERVED", reservationExpiresAt: { lte: now }, payment: { is: null } },
    },
    select: {
      commercialFingerprint: true, reviewVersion: true,
      operations: { where: { type: "REVIEW" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { response: true } },
    },
  });
  const priorWelcomeCheckouts = otherDiscountedCheckouts.filter(row => {
    const review = row.operations[0]?.response as Record<string, unknown> | null;
    if (!review || review.commercialFingerprint !== row.commercialFingerprint || review.reviewVersion !== row.reviewVersion) return true;
    const evidence = review.promotionEvidence as Record<string, unknown> | null;
    return !evidence || evidence.type === "FIRST_STORE_WELCOME";
  }).length;

  if (priorWelcomeCheckouts > 0) {
    return {
      eligible: false,
      discountAmountZar: "0.00",
      reason: "WELCOME_OFFER_ALREADY_RESERVED",
      customerSignupAt: customer.createdAt,
      expiresAt,
    };
  }

  const discountZar = firstStoreWelcomeDiscount({
    orderType: "MARKETPLACE",
    customerSignupAt: customer.createdAt,
    checkedAt: now,
    successfulStoreOrdersBefore,
    priorWelcomeOfferRedemptions,
    merchandiseSubtotalZar,
    policy,
  });

  if (!discountZar || discountZar === "0.00") {
    return {
      eligible: false,
      discountAmountZar: "0.00",
      reason: successfulStoreOrdersBefore > 0 ? "NOT_FIRST_ORDER" : "POLICY_INELIGIBLE",
      customerSignupAt: customer.createdAt,
      expiresAt,
    };
  }

  if (!promotionReady) return {
    eligible: false, discountAmountZar: "0.00", reason: "WELCOME_OFFER_NOT_IN_APPROVED_SCOPE",
    customerSignupAt: customer.createdAt, expiresAt,
  };
  if (actualProduction && !customer.isQaAcceptance) {
    try { await assertSubsidyAccounts(db); }
    catch { return { eligible: false, discountAmountZar: "0.00", reason: "WELCOME_OFFER_FUNDING_UNAVAILABLE", customerSignupAt: customer.createdAt, expiresAt }; }
  }

  return {
    eligible: true,
    discountAmountZar: discountZar,
    customerSignupAt: customer.createdAt,
    expiresAt,
  };
}
