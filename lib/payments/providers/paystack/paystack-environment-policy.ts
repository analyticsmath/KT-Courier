import type { PaymentProviderEnvironment } from "@/lib/payments/types";

type PaymentEnvironmentContext = Readonly<{
  attemptEnvironment: PaymentProviderEnvironment | null | undefined;
  credentialEnvironment: PaymentProviderEnvironment | null;
  isQaAcceptance?: boolean;
  qaAcceptanceRunId?: string | null;
  productionRuntime: boolean;
}>;

/** Credentials, the reserved attempt and the ledger lane must agree before
 * either a webhook or server-side Verify result can affect customer funds. */
export function isPaystackPaymentContextBound(input: PaymentEnvironmentContext): boolean {
  const credentials = input.credentialEnvironment;
  if (!credentials) return false;
  const legacySandbox = !input.productionRuntime && credentials === "SANDBOX";
  const attempt = input.attemptEnvironment ?? (legacySandbox ? "SANDBOX" : null);
  if (!attempt || attempt !== credentials) return false;
  if (input.isQaAcceptance) return attempt === "SANDBOX" && Boolean(input.qaAcceptanceRunId);
  return !input.qaAcceptanceRunId && (!input.productionRuntime || attempt === "PRODUCTION");
}

/** Verify API evidence is distinct from signed webhook evidence. */
export function isPaystackVerifyEnvironmentBound(
  input: PaymentEnvironmentContext & Readonly<{ verifiedDomain: unknown }>,
): boolean {
  if (!isPaystackPaymentContextBound(input)) return false;
  const legacySandbox = !input.productionRuntime && input.credentialEnvironment === "SANDBOX";
  const expectedDomain = input.credentialEnvironment === "PRODUCTION" ? "live" : "test";
  const domain = typeof input.verifiedDomain === "string"
    ? input.verifiedDomain.trim().toLowerCase()
    : null;
  return domain === expectedDomain || (legacySandbox && domain === null);
}

/** Sandbox receipts may reach production only through an explicitly marked
 * QA run; they can never authorize a commercial ledger receipt. */
export function isPaystackReceiptEnvironmentBound(
  input: PaymentEnvironmentContext & Readonly<{
    eventEnvironment: PaymentProviderEnvironment | null | undefined;
    verifiedDomain: unknown;
    payloadDomain?: unknown;
    signatureVerified?: boolean;
  }>,
): boolean {
  if (!isPaystackVerifyEnvironmentBound(input)) return false;
  const legacySandbox = !input.productionRuntime && input.credentialEnvironment === "SANDBOX";
  const event = input.eventEnvironment ?? (legacySandbox ? "SANDBOX" : null);
  if (event !== input.credentialEnvironment) return false;
  if (input.productionRuntime && input.signatureVerified !== true) return false;
  const expectedDomain = input.credentialEnvironment === "PRODUCTION" ? "live" : "test";
  return input.payloadDomain === undefined ||
    (typeof input.payloadDomain === "string" &&
      input.payloadDomain.trim().toLowerCase() === expectedDomain);
}

export function paystackCredentialEnvironment(secretKey: string): PaymentProviderEnvironment | null {
  if (secretKey.startsWith("sk_live_")) return "PRODUCTION";
  if (secretKey.startsWith("sk_test_")) return "SANDBOX";
  return null;
}
