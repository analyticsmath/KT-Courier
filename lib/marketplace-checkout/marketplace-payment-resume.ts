import { hasCurrentPaymentReservation } from "./payment-reservation";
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

type HostedPayment = {
  id: string;
  metadata: unknown;
  provider: string | null;
  status: string;
  latestAttemptNumber: number;
  attempts: readonly (CheckoutAttempt & { provider: string | null })[];
};

export const latestPaymentAttemptQuery = {
  orderBy: { attemptNumber: "desc" as const }, take: 1,
  select: { provider: true, status: true, checkoutActionType: true, redirectUrl: true, expiresAt: true },
};

export function currentHostedRedirect(payment: HostedPayment | null, now = new Date()) {
  const attempt = payment?.attempts[0];
  return payment?.status === "REQUIRES_ACTION" && payment.provider === "PAYSTACK" && attempt?.provider === "PAYSTACK"
    ? restoreMarketplacePaymentRedirect(attempt, now) : null;
}

/** A reservation can outlive a redirect. Expose only the time left to act,
 * never a provider URL, payment identifier or inventory evidence. The write
 * path independently revalidates the hold and the attempt under its own rules. */
export function buyerPaymentWindow(
  checkout: Parameters<typeof hasCurrentPaymentReservation>[0] & {
    payment: HostedPayment | null;
    storeGroups?: readonly { deliveryQuoteExpiresAt: Date | null }[];
    promotionExpiresAt?: Date;
  },
  now = new Date(),
) {
  const closed = { availableUntil: null, remainingMs: 0, canCancel: false };
  const hold = checkout.reservations?.[0];
  if (!hold || checkout.reservations.length !== 1) return closed;
  const payment = checkout.payment;
  if (!hasCurrentPaymentReservation(checkout, payment, now)) {
    const unpaid = checkout.status === "RESERVED" && !payment && !hold.paymentId &&
      hold.checkoutId === checkout.id && hold.status === "ACTIVE" && !hold.consumedAt &&
      !hold.releasedAt && !hold.paymentUncertainAt && hold.expiresAt <= now;
    return { ...closed, canCancel: unpaid };
  }
  let until = hold.expiresAt;
  if (!payment) {
    // Only the first payment needs fresh quotes. Never discard an existing
    // hosted attempt because the delivery quote aged after initialization.
    for (const group of checkout.storeGroups ?? []) {
      if (!group.deliveryQuoteExpiresAt) return { ...closed, canCancel: true };
      if (group.deliveryQuoteExpiresAt < until) until = group.deliveryQuoteExpiresAt;
    }
    if (checkout.promotionExpiresAt && checkout.promotionExpiresAt < until) until = checkout.promotionExpiresAt;
    if (until <= now) return { ...closed, canCancel: true };
  } else {
    // A crash before the first attempt can be resumed for this same payment.
    const canInitialize = payment.status === "CREATED" && payment.latestAttemptNumber === 0 && !payment.attempts.length;
    if (!canInitialize && !currentHostedRedirect(payment, now)) return closed;
    const attemptEnd = payment.attempts[0]?.expiresAt;
    if (attemptEnd && attemptEnd < until) until = attemptEnd;
  }
  return { availableUntil: until.toISOString(), remainingMs: until.getTime() - now.getTime(), canCancel: false };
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
