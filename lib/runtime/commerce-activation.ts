import { hasPersonalCodDecision, isAdminDigitalCheckout } from "@/lib/runtime/digital-checkout";
/**
 * KT Couriers — Authoritative Commerce Activation Authority
 *
 * Single canonical runtime evaluation shared by:
 * - Parcel quote payment-method discovery
 * - Payment provider registration & Paystack checkout readiness
 * - Public parcel checkout & marketplace store checkout gates
 * - Promotions commercial release gate
 * - Admin production readiness & capability matrix
 *
 * Security invariants:
 * - `KT_COMMERCE_ENABLED` ONLY gates public creation/exposure of new commerce.
 * - Turning it off NEVER suppresses verified webhooks, Paystack Verify recovery,
 *   payment reconciliation, refunds for already-paid orders, customer notices,
 *   privacy processing, or 24-hour unpaid parcel expiry.
 * - Turning it on NEVER makes a payment SUCCEEDED, posts a ledger journal,
 *   signs a webhook, approves a store/driver, overrides high-risk cash rules,
 *   authorizes customer wallet bank withdrawals, or alters order snapshots.
 */

import {
  classifyRuntimeEnvironment,
  isCheckoutExposureAllowed,
  type KtRuntimeEnvironment,
} from "@/lib/runtime/deployment-classification";
import {
  resolveCommerceSwitch,
  type CommerceSwitchSource,
  type EnvironmentRecord,
} from "@/lib/runtime/commerce-switch";
import {
  evaluatePaystackCheckoutReadiness,
  isPaystackEftChannelApproved,
  resolvePaystackConfiguration,
  type PaystackMode,
} from "@/lib/payments/providers/paystack/paystack-config";
import type { SafeProviderConfigurationState } from "@/lib/payments/providers/provider-config";
import {
  isDisposableBrowserValidationAllowed,
  isLocalCheckoutValidationAllowed,
  isLocalFullFlowAllowed,
} from "@/lib/testing/safe-postgres-validator";
import {
  validateCommercialReleaseAuthorizationSnapshot,
  type CommercialReleaseAuthorizationSnapshot,
} from "@/lib/runtime/commercial-release-authority";

import { isCommercialOperationIncluded, resolveCommercialLaunchProfile } from "@/lib/runtime/commercial-launch-profile";

export { resolveCommerceSwitch, type CommerceSwitchResolution, type CommerceSwitchSource } from "./commerce-switch";

export type CommerceActivationPolicyContext = Readonly<{
  /** Whether parcel card policy + route/coverage checks passed for the requested quote. Defaults true for platform-level evaluation. */
  parcelPolicyEligible?: boolean;
  /** Whether store checkout policy + certified live store + cart checks passed. Defaults true for platform-level evaluation. */
  storePolicyEligible?: boolean;
  /** Whether approved scoped COD policy + deposit + non-high-risk + driver ceiling checks passed. Defaults false unless explicitly proven. */
  codPolicyEligible?: boolean;
  /** Optional pre-resolved Paystack provider state for read-only admin projections. */
  paystackStateOverride?: SafeProviderConfigurationState;
  /** Verified active RELEASE_AUTHORIZED snapshot required for public production activation. */
  releaseAuthorization?: CommercialReleaseAuthorizationSnapshot | null;
  /** Server-verified scoped Controlled Production Acceptance authorization while public commerce is closed. */
  controlledAcceptanceApproved?: boolean;
  /** Governed control-plane pause active without requiring an env toggle redeploy. */
  governedControlPaused?: boolean;
  /** Reference clock for bounded lease / expiration validation. */
  now?: Date;
}>;

export type CommerceActivation = Readonly<{
  globalRequested: boolean;
  switchSource: CommerceSwitchSource;
  hasConflictingLegacySwitch: boolean;
  runtime: KtRuntimeEnvironment;
  runtimeValid: boolean;
  publicCheckoutExposed: boolean;
  adminDigitalCheckout?: boolean;
  /** Scoped account eligibility; does not expose anonymous/public checkout. */
  controlledCheckoutEligible?: boolean;
  customerCheckoutAllowed?: boolean;
  /** Server-verified signed scope version passed into fresh transaction admission. */
  launchScopeVersion?: number | null;
  parcelCardAllowed: boolean;
  storeCardAllowed: boolean;
  eftChannelAllowed: boolean;
  codOffered: boolean;
  paystackMode: PaystackMode;
  paystackEnvironment: SafeProviderConfigurationState["environment"];
  temporarySandboxActive: boolean;
  localValidationBypassActive: boolean;
  primaryBlockReason: string | null;
  reasonCodes: readonly string[];
  warnings: readonly string[];
}>;

/**
 * Evaluates the single canonical commerce activation decision for the given
 * runtime environment and optional per-flow business policy context.
 */
export function evaluateCommerceActivation(
  source: EnvironmentRecord = process.env,
  context: CommerceActivationPolicyContext = {},
): CommerceActivation {
  const switchState = resolveCommerceSwitch(source);
  const classification = classifyRuntimeEnvironment(source);
  const paystack = resolvePaystackConfiguration(source, {
    releaseAuthorization: context.releaseAuthorization,
    controlledAcceptanceApproved: context.controlledAcceptanceApproved,
    now: context.now,
  });
  const paystackState = context.paystackStateOverride ?? paystack.state;
  const adminDigitalCheckout = isAdminDigitalCheckout(context.releaseAuthorization, source, context.now);
  const eftApproved = !adminDigitalCheckout && isPaystackEftChannelApproved(source);

  const localFullFlow = isLocalFullFlowAllowed(source as NodeJS.ProcessEnv);
  const disposableBrowser = isDisposableBrowserValidationAllowed(source as NodeJS.ProcessEnv);
  const localCheckoutValidation = isLocalCheckoutValidationAllowed(source as NodeJS.ProcessEnv);
  const localValidationBypassActive = localFullFlow || disposableBrowser;

  const temporarySandboxRequested = source.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true";
  const temporarySandboxActive =
    temporarySandboxRequested &&
    Boolean(paystack.runtime && paystack.runtime.environment === "sandbox") &&
    paystackState.active;

  const rawMode = (source.PAYSTACK_MODE?.trim().toLowerCase() || "disabled") as string;
  const paystackMode: PaystackMode =
    rawMode === "live" || rawMode === "test" || rawMode === "disabled"
      ? rawMode
      : "disabled";

  const reasonCodes: string[] = [];
  const warnings: string[] = [...switchState.warnings];

  let publicCheckoutExposed = false;
  let primaryBlockReason: string | null = null;

  if (localValidationBypassActive) {
    publicCheckoutExposed = true;
    warnings.push("LOCAL_VALIDATION_OVERRIDE_ACTIVE");
  } else if (resolveCommercialLaunchProfile(source) === "INVALID") {
    primaryBlockReason = "RELEASE_AUTHORIZATION_SCOPE_MISMATCH";
    reasonCodes.push(primaryBlockReason);
  } else if (!classification.isValid) {
    primaryBlockReason = classification.conflictReason ?? "RUNTIME_CLASSIFICATION_INVALID";
    reasonCodes.push(primaryBlockReason);
  } else if (temporarySandboxRequested && !temporarySandboxActive) {
    primaryBlockReason = "PAYSTACK_SANDBOX_EXPIRED_OR_INVALID";
    reasonCodes.push(primaryBlockReason);
  } else if (!switchState.globalRequested && !temporarySandboxActive && !localCheckoutValidation) {
    primaryBlockReason = "CHECKOUT_PUBLIC_DISABLED";
    reasonCodes.push("COMMERCE_DISABLED_BY_GLOBAL_SWITCH", "CHECKOUT_PUBLIC_DISABLED");
  } else if (context.governedControlPaused === true) {
    primaryBlockReason = "COMMERCIAL_ACTIVATION_PAUSED";
    reasonCodes.push("COMMERCIAL_ACTIVATION_PAUSED");
  } else {
    const exposureAllowedInPrinciple =
      temporarySandboxActive ||
      isCheckoutExposureAllowed(source, true) ||
      localCheckoutValidation;

    if (!exposureAllowedInPrinciple) {
      primaryBlockReason = "CHECKOUT_VALIDATION_FAILED";
      reasonCodes.push("CHECKOUT_VALIDATION_FAILED");
    } else if (
      classification.runtime === "production" &&
      !temporarySandboxActive &&
      !localCheckoutValidation &&
      context.controlledAcceptanceApproved !== true
    ) {
      const authCheck = validateCommercialReleaseAuthorizationSnapshot(
        context.releaseAuthorization,
        { source, now: context.now },
      );
      if (!authCheck.ok && !adminDigitalCheckout) {
        const reason = authCheck.reason ?? "RELEASE_AUTHORIZATION_REQUIRED";
        primaryBlockReason = reason;
        reasonCodes.push(reason);
      } else {
        const readiness = evaluatePaystackCheckoutReadiness(paystackState, {
          adapterPresent: context.paystackStateOverride ? paystackState.configured : Boolean(paystack.runtime),
          requireAdapterPresent: !context.paystackStateOverride,
          requiredChannel: "card",
        });

        if (!readiness.ready) {
          primaryBlockReason = paystackState.blockReason ?? readiness.reasonCode ?? "PAYSTACK_DISABLED";
          reasonCodes.push(readiness.reasonCode);
          if (paystackState.blockReason && !reasonCodes.includes(paystackState.blockReason)) {
            reasonCodes.push(paystackState.blockReason);
          }
        } else {
          publicCheckoutExposed = true;
        }
      }
    } else {
      const readiness = evaluatePaystackCheckoutReadiness(paystackState, {
        adapterPresent: context.paystackStateOverride ? paystackState.configured : Boolean(paystack.runtime),
        requireAdapterPresent: !context.paystackStateOverride,
        requiredChannel: "card",
      });

      if (!readiness.ready) {
        primaryBlockReason = paystackState.blockReason ?? readiness.reasonCode ?? "PAYSTACK_DISABLED";
        reasonCodes.push(readiness.reasonCode);
        if (paystackState.blockReason && !reasonCodes.includes(paystackState.blockReason)) {
          reasonCodes.push(paystackState.blockReason);
        }
      } else {
        publicCheckoutExposed = true;
      }
    }
  }

  // The public switch stays OFF during bounded acceptance. A server-verified
  // enrolled account can still discover its permitted payment method; booking
  // handlers must continue to consume the independently approved window quota.
  const controlledCheckoutEligible =
    context.controlledAcceptanceApproved === true &&
    context.governedControlPaused !== true &&
    classification.isValid &&
    classification.runtime === "production" &&
    paystackMode === "live" &&
    !temporarySandboxActive &&
    resolveCommercialLaunchProfile(source) !== "INVALID" &&
    evaluatePaystackCheckoutReadiness(paystackState, {
      adapterPresent: context.paystackStateOverride ? paystackState.configured : Boolean(paystack.runtime),
      requireAdapterPresent: !context.paystackStateOverride,
      requiredChannel: "card",
    }).ready;
  const customerCheckoutAllowed = publicCheckoutExposed || controlledCheckoutEligible;
  if (controlledCheckoutEligible && !publicCheckoutExposed) {
    reasonCodes.push("CONTROLLED_ACCEPTANCE_ACCOUNT_ONLY");
  }

  const parcelPolicyEligible = context.parcelPolicyEligible ?? true;
  const storePolicyEligible = context.storePolicyEligible ?? true;
  const codPolicyEligible = context.codPolicyEligible ?? false;

  const parcelCardAllowed = customerCheckoutAllowed && parcelPolicyEligible && isCommercialOperationIncluded("PARCEL_CARD_CHECKOUT", source);
  const storeCardAllowed = customerCheckoutAllowed && storePolicyEligible && isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", source);
  const eftChannelAllowed = customerCheckoutAllowed && eftApproved && isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT", source);
  const codInScope = !adminDigitalCheckout || hasPersonalCodDecision(context.releaseAuthorization);
  const codOffered = codInScope && customerCheckoutAllowed && codPolicyEligible && isCommercialOperationIncluded("COD", source);

  if (!isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", source)) reasonCodes.push("MARKETPLACE_OUTSIDE_RELEASE_SCOPE");
  if (!codInScope || !isCommercialOperationIncluded("COD", source)) reasonCodes.push("COD_OUTSIDE_RELEASE_SCOPE");
  if (adminDigitalCheckout || !isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT", source)) reasonCodes.push("EFT_OUTSIDE_RELEASE_SCOPE");

  if (publicCheckoutExposed && !parcelPolicyEligible) {
    reasonCodes.push("PARCEL_CARD_POLICY_INELIGIBLE");
  }
  if (publicCheckoutExposed && !storePolicyEligible) {
    reasonCodes.push("STORE_CARD_POLICY_INELIGIBLE");
  }
  if (publicCheckoutExposed && context.codPolicyEligible === false) {
    reasonCodes.push("COD_POLICY_INELIGIBLE");
  }

  return Object.freeze({
    globalRequested: switchState.globalRequested,
    switchSource: switchState.source,
    hasConflictingLegacySwitch: switchState.hasConflictingLegacySwitch,
    runtime: classification.runtime,
    runtimeValid: classification.isValid,
    publicCheckoutExposed,
    adminDigitalCheckout,
    controlledCheckoutEligible,
    customerCheckoutAllowed,
    launchScopeVersion: publicCheckoutExposed ? context.releaseAuthorization?.launchScopeVersion ?? null : null,
    parcelCardAllowed,
    storeCardAllowed,
    eftChannelAllowed,
    codOffered,
    paystackMode,
    paystackEnvironment: paystackState.environment,
    temporarySandboxActive,
    localValidationBypassActive,
    primaryBlockReason,
    reasonCodes: Object.freeze([...new Set(reasonCodes)]),
    warnings: Object.freeze([...new Set(warnings)]),
  });
}
