import type { SubscriptionContractRepository } from "@/lib/subscriptions/subscription-contract.service";
import type { SubscriptionReviewRepository } from "@/lib/subscriptions/subscription-review.service";
import { assertSubscriptionsProductionReady, resolveSubscriptionsGovernedReady, type SubscriptionLockedOperation } from "@/lib/subscriptions/production-lock";
import { createPrismaSubscriptionContractRepository, createPrismaSubscriptionReviewRepository } from "./prisma-subscription.repository";
import { createPaystackRecurringProvider } from "./providers/paystack-recurring-provider";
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

/** Only the independently governed module may expose production billing. */
export async function resolveSubscriptionProductionComposition(): Promise<SubscriptionProductionComposition> {
  if (!await resolveSubscriptionsGovernedReady()) assertSubscriptionsProductionReady("PROVIDER_AUTHORIZATION");
  return {
    reviews: createPrismaSubscriptionReviewRepository(),
    contracts: createPrismaSubscriptionContractRepository(),
    recurringProvider: createPaystackRecurringProvider(),
    phase10Authority: "payment-preparation.service / Payment",
    phase12Authority: "paystack-webhook-application.service",
    phase15Authority: "refund-request.service",
    lifecycleRepositories: "prisma-subscription-lifecycle.repository",
  };
}

export async function resolveAndAssertSubscriptionOperation(operation: SubscriptionLockedOperation): Promise<SubscriptionProductionComposition> {
  if (!await resolveSubscriptionsGovernedReady()) assertSubscriptionsProductionReady(operation);
  return resolveSubscriptionProductionComposition();
}
