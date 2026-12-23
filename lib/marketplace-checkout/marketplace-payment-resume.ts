import type { MarketplacePaymentPreparationRepository, MarketplacePaymentPreparationResult } from "./marketplace-payment-preparation.service";
import { MarketplaceCheckoutError } from "./errors";
import { validatePaystackAuthorizationUrl } from "@/lib/payments/providers/paystack/paystack-client";

type CheckoutAttempt = Readonly<{
  status: string;
  checkoutActionType: string | null;
  redirectUrl: string | null;
  expiresAt: Date | null;
}>;

/**
 * Reuse a previously-authorized provider URL after a browser interruption.
 * Never start a second attempt or redirect an already-settled/unknown payment.
 */
export function restoreMarketplacePaymentRedirect(attempt: CheckoutAttempt | null | undefined, now = new Date()):
  Readonly<{ type: "REDIRECT_GET"; endpoint: string }> | null {
  if (!attempt || attempt.status !== "REQUIRES_ACTION" ||
    attempt.checkoutActionType !== "REDIRECT_GET" ||
    !attempt.redirectUrl || (attempt.expiresAt && attempt.expiresAt <= now)) return null;
  try {
    return Object.freeze({ type: "REDIRECT_GET" as const, endpoint: validatePaystackAuthorizationUrl(attempt.redirectUrl) });
  } catch {
    return null;
  }
}

/** The operation receipt is immutable, but the right to redirect can end
 * between requests, or while the provider was responding. Re-read the
 * committed attempt without running payment work a second time. */
export async function currentMarketplacePaymentResult(
  repository: MarketplacePaymentPreparationRepository,
  reference: string,
  result: MarketplacePaymentPreparationResult,
) {
  if (!result.providerAction) return result;
  const current = await repository.readCheckout(reference);
  const payment = current?.payment;
  if (payment?.id === result.paymentId && payment.publicReference === result.paymentReference) {
    if (payment.status === "SUCCEEDED" && payment.successLedgerJournalId) {
      return { ...result, providerAction: null, statusCheckRequired: true };
    }
    if (current?.reservationActive && payment.providerAction &&
        result.providerAction.type === "REDIRECT_GET" &&
        payment.providerAction.endpoint === result.providerAction.endpoint) return result;
  }
  throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED",
    "This payment link is no longer current. Check your payment and stock reservation before continuing.");
}
