import {
  isDisposableBrowserValidationAllowed,
  isLocalFullFlowAllowed,
} from "@/lib/testing/safe-postgres-validator";
import { evaluateCommerceActivation } from "@/lib/runtime/commerce-activation";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import { isActualProductionInstance } from "@/lib/promotions/production-lock";
import { resolveQaAcceptanceLaneConfig } from "@/lib/qa-acceptance/config";
import type { CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";

export const MARKETPLACE_CHECKOUT_PRODUCTION_VALIDATION_APPROVED =
  true as const;
export const MARKETPLACE_CHECKOUT_PUBLIC_BLOCK_REASON =
  "CHECKOUT_VALIDATION_FAILED" as const;
export const MARKETPLACE_CHECKOUT_PRODUCTION_BLOCK_REASON =
  "CHECKOUT_VALIDATION_FAILED" as const;

export class MarketplaceCheckoutProductionLockedError extends Error {
  readonly code: string;

  constructor(
    readonly operation:
      | "DELIVERY_QUOTE"
      | "CHECKOUT_REVIEW"
      | "ACKNOWLEDGEMENT"
      | "RESERVATION"
      | "PAYMENT"
      | "ORDER_FINALIZATION"
      | "SETTLEMENT"
      | "CANCELLATION",
    code: string = MARKETPLACE_CHECKOUT_PUBLIC_BLOCK_REASON,
  ) {
    super(`${operation} is inactive: ${code}.`);
    this.code = code;
    this.name = "MarketplaceCheckoutProductionLockedError";
  }
}

export function evaluateMarketplaceCheckoutPublicGate(
  source: Record<string, string | undefined> = process.env,
  options: Readonly<{ releaseAuthorization?: CommercialReleaseAuthorizationSnapshot | null; now?: Date }> = {},
): Readonly<{ enabled: boolean; blockReason: string | null }> {
  const activation = evaluateCommerceActivation(source, {
    releaseAuthorization: options.releaseAuthorization,
    now: options.now,
  });
  return Object.freeze({
    enabled: activation.storeCardAllowed,
    blockReason: activation.storeCardAllowed
      ? null
      : (activation.primaryBlockReason ?? (!isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", source)
          ? "MARKETPLACE_OUTSIDE_RELEASE_SCOPE" : MARKETPLACE_CHECKOUT_PUBLIC_BLOCK_REASON)),
  });
}

export function assertMarketplaceCheckoutProductionReady(
  operation: MarketplaceCheckoutProductionLockedError["operation"],
  testApproval?: {
    approved?: true;
    qaAcceptanceApproved?: true;
    controlledAcceptanceApproved?: true;
    existingPaidLiabilityApproved?: true;
    releaseAuthorization?: CommercialReleaseAuthorizationSnapshot | null;
    now?: Date;
  },
  source: Record<string, string | undefined> = process.env,
): void {
  if (testApproval?.approved === true) {
    if (isActualProductionInstance(source)) {
      throw new MarketplaceCheckoutProductionLockedError(
        operation,
        "PRODUCTION_TEST_APPROVAL_FORBIDDEN",
      );
    }
    return;
  }
  if (testApproval?.qaAcceptanceApproved === true) {
    if (resolveQaAcceptanceLaneConfig(source).eligible) {
      return;
    }
  }
  if (
    testApproval?.existingPaidLiabilityApproved === true &&
    (operation === "ORDER_FINALIZATION" || operation === "SETTLEMENT" || operation === "RESERVATION" || operation === "CANCELLATION")
  ) {
    return;
  }
  // Only already-funded settlement/finalization above is exempt. An old
  // controlled window does not widen a newer parcel-only commercial profile.
  if (!isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", source)) {
    throw new MarketplaceCheckoutProductionLockedError(operation, "MARKETPLACE_OUTSIDE_RELEASE_SCOPE");
  }
  if (testApproval?.controlledAcceptanceApproved === true) return;
  if (
    isLocalFullFlowAllowed(source as NodeJS.ProcessEnv) ||
    isDisposableBrowserValidationAllowed(source as NodeJS.ProcessEnv)
  ) return;
  const gate = evaluateMarketplaceCheckoutPublicGate(source, {
    releaseAuthorization: testApproval?.releaseAuthorization,
    now: testApproval?.now,
  });
  if (!gate.enabled) {
    throw new MarketplaceCheckoutProductionLockedError(
      operation,
      gate.blockReason ?? MARKETPLACE_CHECKOUT_PUBLIC_BLOCK_REASON,
    );
  }
}

export function marketplaceCheckoutProductionReady(
  source: Record<string, string | undefined> = process.env,
): boolean {
  return evaluateMarketplaceCheckoutPublicGate(source).enabled;
}
