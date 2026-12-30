export type PaystackReturnPresentation = Readonly<{
  title: string;
  description: string;
  tone: "success" | "information" | "warning";
}>;

/** Browser query strings are not payment evidence. The canonical payment
 * status wins over cancelled/returned flags supplied in the callback URL. */
export function resolvePaystackReturnPresentation(
  canonicalStatus: string,
  cancelledInBrowser: boolean,
): PaystackReturnPresentation {
  if (canonicalStatus === "SUCCEEDED") {
    return {
      title: "Payment confirmed",
      description: "We’ve verified your payment. Keep the reference below in case you need help.",
      tone: "success",
    };
  }
  if (["FAILED", "CANCELLED", "EXPIRED"].includes(canonicalStatus)) {
    return {
      title: "Payment not completed",
      description: "This payment didn’t go through. If your bank shows a charge, contact us before paying again.",
      tone: "warning",
    };
  }
  if (cancelledInBrowser) {
    return {
      title: "Checkout not completed",
      description: "Checkout closed before we could confirm your payment. Check the status before trying again.",
      tone: "warning",
    };
  }
  return {
    title: "We are checking your payment",
    description: "We’re waiting for Paystack to confirm the result. Please don’t pay again while we check.",
    tone: "information",
  };
}
