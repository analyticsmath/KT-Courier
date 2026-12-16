import { PaymentError } from "@/lib/payments/errors";

/** Admission only: never use this to suppress verification of an existing charge. */
export function assertParcelPaymentDeadlineOpen(
  paymentDueAt: Date | null | undefined,
  now: Date = new Date(),
): void {
  if (paymentDueAt && paymentDueAt.getTime() <= now.getTime()) {
    throw new PaymentError(
      "PAYMENT_ORDER_NOT_PAYABLE",
      "The 24-hour payment deadline has passed. Book a new delivery.",
    );
  }
}
