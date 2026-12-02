import { PaymentError } from "./errors";
import type { PaymentProviderCode } from "./types";
import {
  buildMarketplacePaystackCallbackUrls,
  buildPaystackCallbackUrls,
  type PaystackCallbackUrls,
} from "./providers/paystack/paystack-callback-urls";

export type PaymentCallbackUrls = Readonly<{
  returnUrl: string;
  cancelUrl: string;
  notificationUrl: string;
  returnRouteId: "paystack-return" | "payfast-return";
  cancelRouteId: "paystack-cancel" | "payfast-cancel";
  notificationRouteId: "paystack-webhook" | "payfast-itn-reserved";
}>;

export function buildServerPaymentCallbackUrls(
  publicReference: string,
  provider: PaymentProviderCode = "PAYSTACK",
): PaystackCallbackUrls {
  const configuredOrigin = process.env.PAYMENT_APP_ORIGIN;
  if (!configuredOrigin) {
    throw new PaymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Server payment callback origin is not configured.");
  }
  let origin: URL;
  try {
    origin = new URL(configuredOrigin);
  } catch {
    throw new PaymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Server payment callback origin is invalid.");
  }
  const isHttpAllowed = origin.protocol === "http:" && (origin.hostname === "localhost" || origin.hostname === "127.0.0.1");
  if ((origin.protocol !== "https:" && !isHttpAllowed) || origin.username || origin.password || origin.pathname !== "/") {
    throw new PaymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Server payment callback origin failed the safety policy.");
  }
  if ((provider as string) === "PAYFAST") {
    throw new PaymentError(
      "PAYMENT_PROVIDER_NOT_SUPPORTED",
      "Payfast is permanently retired. Digital payments are Paystack-only.",
    );
  }
  return buildPaystackCallbackUrls(origin.origin, publicReference);
}


export function buildServerMarketplacePaymentCallbackUrls(
  publicReference: string,
): PaymentCallbackUrls {
  const configuredOrigin = process.env.PAYMENT_APP_ORIGIN;
  if (!configuredOrigin) {
    throw new PaymentError(
      "PAYMENT_PROVIDER_CONFIGURATION_INVALID",
      "Server payment callback origin is not configured.",
    );
  }
  return buildMarketplacePaystackCallbackUrls(configuredOrigin, publicReference);
}
