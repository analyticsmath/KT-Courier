import type { DigitalCheckoutProviderCode } from "../types";

export type SafeProviderConfigurationState = Readonly<{
  code: DigitalCheckoutProviderCode;
  configured: boolean;
  active: boolean;
  credentialVersionConfigured: boolean;
  sourceAddressTrustConfigured: boolean;
  itnVerificationImplemented: boolean;
  productionValidationApproved: boolean;
  environment: "not-configured" | "test-injected" | "sandbox" | "production";
  errorCategory: "NOT_CONFIGURED" | "CONFIGURATION" | "NONE";
  blockReason:
    | "PAYSTACK_DISABLED"
    | "COMMERCIAL_ACTIVATION_PAUSED"
    | "RELEASE_AUTHORIZATION_SCOPE_MISMATCH"
    | "PROVIDER_DISABLED"
    | "CONFIGURATION_INVALID"
    | "CONSOLIDATED_VALIDATION_NOT_APPROVED"
    | "TEMP_SANDBOX_EXPIRED"
    | null;
  temporarySandboxExpired?: boolean;
}>;

export function unconfiguredProviderState(code: DigitalCheckoutProviderCode): SafeProviderConfigurationState {
  return Object.freeze({
    code,
    configured: false,
    active: false,
    credentialVersionConfigured: false,
    sourceAddressTrustConfigured: false,
    itnVerificationImplemented: true,
    productionValidationApproved: false,
    environment: "not-configured",
    errorCategory: "NOT_CONFIGURED",
    blockReason: "PAYSTACK_DISABLED",
  });
}

export function injectedTestProviderState(code: DigitalCheckoutProviderCode): SafeProviderConfigurationState {
  return Object.freeze({
    code,
    configured: true,
    active: true,
    credentialVersionConfigured: true,
    sourceAddressTrustConfigured: true,
    itnVerificationImplemented: true,
    productionValidationApproved: false,
    environment: "test-injected",
    errorCategory: "NONE",
    blockReason: null,
  });
}
