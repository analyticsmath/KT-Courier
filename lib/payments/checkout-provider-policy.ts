import { PaymentError } from "./errors";

/** An unallocated payment can start on Paystack. Never rewrite an existing
 * payment owned by a retired provider or a manual wallet settlement. */
export function supportsPaystackCheckout(provider: string | null | undefined) {
  return provider == null || provider === "PAYSTACK";
}

export function assertPaystackCheckout(provider: string | null | undefined) {
  if (!supportsPaystackCheckout(provider)) {
    throw new PaymentError("PAYMENT_ORDER_NOT_PAYABLE", "This payment record cannot start a new online checkout.");
  }
}
