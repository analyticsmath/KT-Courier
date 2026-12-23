import { isAdminDigitalCheckout } from "@/lib/runtime/digital-checkout";
import { PaymentError } from "../errors";
import { readGovernedCommerceControlState } from "@/lib/governance/commercial-scope";
import { resolveCommercialLaunchProfile, isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import type { PaymentProviderCode } from "../types";
import type { PaymentProviderAdapter, PaymentProviderCapabilities } from "./payment-provider-adapter";
import { PaystackAdapter, PAYSTACK_CAPABILITIES } from "./paystack/paystack-adapter";
import {
  evaluatePaystackCheckoutReadiness,
  isPaystackEftChannelApproved,
  resolvePaystackConfiguration,
  type PaystackConfigurationOptions,
  type PaystackCheckoutReadinessResult,
} from "./paystack/paystack-config";
import { resolveVerifiedCommercialReleaseAuthorization } from "@/lib/runtime/commercial-release-authority.server";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { resolveCommerceSwitch } from "@/lib/runtime/commerce-switch";
import {
  injectedTestProviderState,
  type SafeProviderConfigurationState,
  unconfiguredProviderState,
} from "./provider-config";

export const KNOWN_PAYMENT_PROVIDER_CODES = Object.freeze(["PAYSTACK"] as const);

export type PaymentProviderReadinessDto = Readonly<{
  code: SafeProviderConfigurationState["code"];
  configured: boolean;
  active: boolean;
  environment: SafeProviderConfigurationState["environment"];
  errorCategory: SafeProviderConfigurationState["errorCategory"];
  blockReason: SafeProviderConfigurationState["blockReason"];
  credentialVersionConfigured: boolean;
  sourceAddressTrustConfigured: boolean;
  itnVerificationImplemented: boolean;
  productionValidationApproved: boolean;
  checkoutReadiness: PaystackCheckoutReadinessResult;
  eftReadiness: PaystackCheckoutReadinessResult;
  capabilities: PaymentProviderCapabilities;
}>;

export class PaymentProviderRegistry {
  readonly launchScopeVersion: number | null;
  readonly controlledAcceptanceApproved: boolean;
  readonly #eftChannelApproved: boolean;
  readonly #adapters = new Map<PaymentProviderCode, PaymentProviderAdapter>();
  readonly #configuration = new Map<PaymentProviderCode, SafeProviderConfigurationState>();

  constructor(options?: {
    adapters?: readonly PaymentProviderAdapter[];
    configuration?: readonly SafeProviderConfigurationState[];
    launchScopeVersion?: number | null;
    controlledAcceptanceApproved?: boolean;
    eftChannelApproved?: boolean;
  }) {
    this.launchScopeVersion = options?.launchScopeVersion ?? null;
    this.controlledAcceptanceApproved = options?.controlledAcceptanceApproved === true;
    this.#eftChannelApproved = options?.eftChannelApproved ?? (isPaystackEftChannelApproved() && isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT"));
    for (const state of options?.configuration ?? []) {
      if (state.code !== "PAYSTACK") throw new PaymentError("PAYMENT_PROVIDER_NOT_SUPPORTED", "Only Paystack can be configured.");
      this.#configuration.set(state.code, state);
    }
    for (const adapter of options?.adapters ?? []) {
      if (adapter.code !== "PAYSTACK") {
        throw new PaymentError("PAYMENT_PROVIDER_NOT_SUPPORTED", `Payment provider ${adapter.code} is not supported.`);
      }
      if (this.#adapters.has(adapter.code)) {
        throw new PaymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Payment provider is registered more than once.");
      }
      this.#adapters.set(adapter.code, adapter);
      if (!this.#configuration.has(adapter.code)) this.#configuration.set(adapter.code, injectedTestProviderState(adapter.code));
    }
  }

  getAdapter(code: PaymentProviderCode): PaymentProviderAdapter {
    if ((code as string) === "PAYFAST") {
      throw new PaymentError("PAYMENT_PROVIDER_NOT_SUPPORTED", "Payfast is no longer supported for new transactions.");
    }
    const adapter = this.#adapters.get(code);
    const state = this.#configuration.get(code);
    const checkoutReadiness = evaluatePaystackCheckoutReadiness(state, {
      adapterPresent: Boolean(adapter),
      requireAdapterPresent: true,
    });
    if (checkoutReadiness.reasonCode === "LIVE_CHECKOUT_NOT_AUTHORIZED") {
      throw new PaymentError("PAYMENT_PROVIDER_PRODUCTION_NOT_READY", `${code} production checkout is unavailable until validation is approved.`);
    }
    if (
      checkoutReadiness.reasonCode === "PROVIDER_CONFIG_INVALID" ||
      checkoutReadiness.reasonCode === "TEMP_SANDBOX_EXPIRED"
    ) {
      throw new PaymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", `${code} provider configuration is invalid.`);
    }
    if (!adapter || !checkoutReadiness.ready) {
      throw new PaymentError("PAYMENT_PROVIDER_NOT_CONFIGURED", `${code} provider is not configured.`);
    }
    return adapter;
  }

  readiness(): readonly PaymentProviderReadinessDto[] {
    return KNOWN_PAYMENT_PROVIDER_CODES.map((code) => {
      const adapter = this.#adapters.get(code);
      const configuration = this.#configuration.get(code) ?? unconfiguredProviderState(code);
      const checkoutReadiness = evaluatePaystackCheckoutReadiness(configuration, {
        adapterPresent: Boolean(adapter),
      });
      const eftReadiness = evaluatePaystackCheckoutReadiness(configuration, {
        adapterPresent: Boolean(adapter),
        requiredChannel: "eft",
        eftChannelApproved: this.#eftChannelApproved,
      });
      return Object.freeze({
        code,
        configured: configuration.configured,
        active: configuration.active,
        environment: configuration.environment,
        errorCategory: configuration.errorCategory,
        blockReason: configuration.blockReason,
        credentialVersionConfigured: configuration.credentialVersionConfigured,
        sourceAddressTrustConfigured: configuration.sourceAddressTrustConfigured,
        itnVerificationImplemented: configuration.itnVerificationImplemented,
        productionValidationApproved: configuration.productionValidationApproved,
        checkoutReadiness,
        eftReadiness,
        capabilities: adapter?.capabilities ?? PAYSTACK_CAPABILITIES,
      });
    });
  }
}

export function createProductionPaymentProviderRegistry(
  options?: PaystackConfigurationOptions,
  source: Readonly<Record<string, string | undefined>> = process.env,
): PaymentProviderRegistry {
  const paystackResolution = resolvePaystackConfiguration(source, options);

  const adapters: PaymentProviderAdapter[] = [];
  if (paystackResolution.runtime && paystackResolution.state.active) {
    adapters.push(new PaystackAdapter(paystackResolution.runtime));
  }

  return new PaymentProviderRegistry({
    adapters,
    configuration: [paystackResolution.state],
    launchScopeVersion: options?.releaseAuthorization?.launchScopeVersion,
    controlledAcceptanceApproved: options?.controlledAcceptanceApproved,
    eftChannelApproved: !isAdminDigitalCheckout(options?.releaseAuthorization, source, options?.now) && isPaystackEftChannelApproved(source) && isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT", source),
  });
}

export async function createAuthorizedProductionPaymentProviderRegistry(
  options?: PaystackConfigurationOptions & Readonly<{ bypassCache?: boolean }>,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Promise<PaymentProviderRegistry> {
  const classification = classifyRuntimeEnvironment(source);
  const switchState = resolveCommerceSwitch(source);
  const rawMode = source.PAYSTACK_MODE?.trim().toLowerCase() ?? "disabled";
  const tempSandbox = source.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true";

  const invalidScope = resolveCommercialLaunchProfile(source) === "INVALID";
  const paused = classification.isValid && classification.runtime === "production" && !tempSandbox
    ? (await readGovernedCommerceControlState()).paused
    : false;
  if (paused || invalidScope) {
    const paystack = resolvePaystackConfiguration(source, options);
    return new PaymentProviderRegistry({
      configuration: [{
        ...paystack.state,
        active: false,
        errorCategory: "CONFIGURATION",
        blockReason: paused ? "COMMERCIAL_ACTIVATION_PAUSED" : "RELEASE_AUTHORIZATION_SCOPE_MISMATCH",
      }],
    });
  }

  let releaseAuthorization = options?.releaseAuthorization;
  if (
    releaseAuthorization === undefined &&
    options?.controlledAcceptanceApproved !== true &&
    classification.isValid &&
    classification.runtime === "production" &&
    rawMode === "live" &&
    !tempSandbox &&
    switchState.globalRequested
  ) {
    releaseAuthorization = await resolveVerifiedCommercialReleaseAuthorization({
      env: source,
      bypassCache: options?.bypassCache,
      now: options?.now,
    });
  }

  return createProductionPaymentProviderRegistry(
    { ...options, releaseAuthorization },
    source,
  );
}
