import { SubscriptionError } from "@/lib/subscriptions/errors";

export const SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED = false as const;
export const SUBSCRIPTIONS_PRODUCTION_BLOCK_REASON = "CONSOLIDATED_VALIDATION_NOT_APPROVED" as const;

export type SubscriptionLockedOperation =
  | "PLAN_ACTIVATION"
  | "PROVIDER_AUTHORIZATION"
  | "INITIAL_PAYMENT"
  | "RECURRING_CHARGE"
  | "ENTITLEMENT_CONSUMPTION"
  | "CANCELLATION_PROVIDER_MUTATION"
  | "PROVIDER_SYNCHRONIZATION"
  | "ADMIN_RECOVERY"
  | "PAUSE_RESUME";

/** There is deliberately no environment-variable bypass. */
export function assertSubscriptionsProductionReady(
  operation: SubscriptionLockedOperation,
  testApproval?: { approved: true },
): void {
  if (SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED || testApproval?.approved === true) return;
  throw new SubscriptionError(
    SUBSCRIPTIONS_PRODUCTION_BLOCK_REASON,
    `${SUBSCRIPTIONS_PRODUCTION_BLOCK_REASON}: ${operation} is unavailable until consolidated validation is approved.`,
  );
}

export function subscriptionsProductionReady(): boolean {
  return SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED;
}

export async function resolveSubscriptionsGovernedReady(
  options: Readonly<{ db?: unknown; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; now?: Date }> = {},
): Promise<boolean> {
  if (SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED) return true;
  const { readOptionalModuleActivation } = await import("@/lib/governance/commercial-scope");
  const state = await readOptionalModuleActivation("SUBSCRIPTIONS", options as never);
  return state.active;
}

export async function assertSubscriptionsGovernedReady(
  operation: SubscriptionLockedOperation,
  options: Readonly<{ db?: unknown; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; now?: Date }> = {},
): Promise<void> {
  if (await resolveSubscriptionsGovernedReady(options)) return;
  throw new SubscriptionError(
    SUBSCRIPTIONS_PRODUCTION_BLOCK_REASON,
    `${SUBSCRIPTIONS_PRODUCTION_BLOCK_REASON}: ${operation} is unavailable until consolidated validation is approved.`,
  );
}

/** Fresh subscription purchases require both module approval and the exact
 * public release grant for a scope that explicitly includes subscriptions. */
export async function canStartSubscriptionCheckout(): Promise<boolean> {
  try {
    if (!await resolveSubscriptionsGovernedReady()) return false;
    const { readGovernedCommercialLaunchScope } = await import("@/lib/governance/commercial-scope");
    const { evaluateLiveCommerceActivation } = await import("@/lib/runtime/commercial-release-authority.server");
    const [scope, activation] = await Promise.all([readGovernedCommercialLaunchScope(), evaluateLiveCommerceActivation()]);
    return scope.readAvailable === true && scope.approved && !scope.excludedCapabilities.includes("SUBSCRIPTIONS") &&
      activation.publicCheckoutExposed && activation.launchScopeVersion === scope.version;
  } catch { return false; }
}
