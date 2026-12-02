import type { SubscriptionContractRepository } from "@/lib/subscriptions/subscription-contract.service";
import type { SubscriptionReviewRepository } from "@/lib/subscriptions/subscription-review.service";
import { assertSubscriptionsProductionReady, type SubscriptionLockedOperation } from "@/lib/subscriptions/production-lock";
import { SubscriptionError } from "@/lib/subscriptions/errors";
import type { RecurringPaymentProvider } from "@/lib/subscriptions/providers/recurring-payment-provider";

export type SubscriptionProductionComposition = Readonly<{
  reviews: SubscriptionReviewRepository;
  contracts: SubscriptionContractRepository;
  recurringProvider: RecurringPaymentProvider;
  phase10Authority: "payment-preparation.service / Payment";
  phase12Authority: "paystack-webhook-application.service";
  phase15Authority: "refund-request.service";
  lifecycleRepositories: "prisma-subscription-lifecycle.repository";
}>;

/**
 * Resolves concrete subscription authorities behind the production validation lock.
 * PayFast recurring payments are permanently retired; recurring billing remains locked
 * until consolidated Paystack recurring validation is approved.
 */
export function resolveSubscriptionProductionComposition(): SubscriptionProductionComposition {
  assertSubscriptionsProductionReady("PROVIDER_AUTHORIZATION");
  throw new SubscriptionError(
    "CONSOLIDATED_VALIDATION_NOT_APPROVED",
    "Recurring subscription billing is permanently retired from PayFast and unavailable until consolidated Paystack validation is approved.",
  );
}

export function resolveAndAssertSubscriptionOperation(operation: SubscriptionLockedOperation): SubscriptionProductionComposition {
  const composition = resolveSubscriptionProductionComposition();
  assertSubscriptionsProductionReady(operation);
  return composition;
}
