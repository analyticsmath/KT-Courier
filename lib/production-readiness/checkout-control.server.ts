import { readGovernedCommerceControlState, readGovernedCommercialLaunchScope } from "@/lib/governance/commercial-scope";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import { evaluateCommerceActivation } from "@/lib/runtime/commerce-activation";
import { resolveVerifiedCommercialReleaseAuthorization } from "@/lib/runtime/commercial-release-authority.server";
import { digitalCheckoutConfig, supportsDigitalScope } from "@/lib/runtime/digital-checkout";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";

// This small projection also powers the action endpoint. The control must
// remain available when unrelated reports or external diagnostic probes fail.
export async function readCheckoutControlPanel() {
  const [control, scope, releaseAuthorization] = await Promise.all([
    readGovernedCommerceControlState(),
    readGovernedCommercialLaunchScope(),
    resolveVerifiedCommercialReleaseAuthorization({ bypassCache: true }).catch(() => null),
  ]);
  const activation = evaluateCommerceActivation(process.env, {
    releaseAuthorization, governedControlPaused: control.paused,
  });
  const { runtime } = resolvePaystackConfiguration(process.env, { releaseAuthorization });
  const production = activation.runtimeValid && activation.runtime === "production";
  const liveProvider = production && runtime?.mode === "live" && runtime.environment === "production";
  const unavailable = control.paused && control.version === 0;
  const canEnableDigital = liveProvider && !unavailable && !!digitalCheckoutConfig(process.env) &&
    releaseAuthorization?.reason === "RELEASE_AUTHORIZATION_NOT_FOUND" && !releaseAuthorization.revoked &&
    !releaseAuthorization.authorized && supportsDigitalScope(scope, process.env) &&
    !activation.adminDigitalCheckout;
  const parcelOpen = liveProvider && activation.parcelCardAllowed;
  const shopOpen = liveProvider && activation.storeCardAllowed;
  return {
    version: control.version,
    scopeVersion: scope.version,
    paused: control.paused,
    unavailable,
    parcelOpen,
    shopOpen,
    shopIncluded: isCommercialOperationIncluded("MARKETPLACE_CHECKOUT"),
    canEnableDigital,
    reason: unavailable ? "CONTROL_UNAVAILABLE"
      : !production ? "NOT_PRODUCTION"
      : activation.temporarySandboxActive ? "SANDBOX"
      : !liveProvider ? "PAYSTACK_CONFIGURATION"
      : control.paused ? "COMMERCIAL_ACTIVATION_PAUSED"
      : activation.primaryBlockReason,
  };
}

export type CheckoutPanel = Awaited<ReturnType<typeof readCheckoutControlPanel>>;
