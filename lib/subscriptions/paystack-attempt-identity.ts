import { createHash } from "node:crypto";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import { SubscriptionError } from "./errors";

/** Paystack accepts only letters, digits, '-', '.' and '='. The invoice's
 * internal identity may include underscores or base64url characters.
 * Derive one stable, injective-in-practice merchant reference instead of
 * stripping characters (which would introduce collisions). */
export function subscriptionPaystackMerchantReference(invoiceReference: string): string {
  if (!invoiceReference || invoiceReference.length > 200) throw new SubscriptionError("SUBSCRIPTION_PROVIDER_PROTOCOL_INVALID", "Invalid immutable invoice reference.");
  return "sub-" + createHash("sha256").update(invoiceReference, "utf8").digest("hex");
}

/** Match the exact payment runtime, including temporary sandbox and rotated
 * credential versions. Never silently default a production attempt to test. */
export function subscriptionPaystackAttemptIdentity(
  invoiceReference: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
) {
  const { runtime } = resolvePaystackConfiguration(env);
  if (!runtime) throw new SubscriptionError("SUBSCRIPTION_PROVIDER_PROTOCOL_INVALID", "Paystack runtime configuration is unavailable.");
  return {
    merchantReference: subscriptionPaystackMerchantReference(invoiceReference),
    providerEnvironment: runtime.environment === "production" ? "PRODUCTION" as const : "SANDBOX" as const,
    providerProtocolVersion: runtime.checkoutAuditVersion,
    configurationFingerprint: runtime.configurationFingerprint,
    providerCredentialVersion: runtime.credentialVersion,
  };
}
