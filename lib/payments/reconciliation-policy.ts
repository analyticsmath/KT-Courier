import type { PaymentProviderCode, PaymentReconciliationReasonCode } from "@/lib/payments/types";

export type ReconciliationPriorityCode = "CRITICAL" | "HIGH" | "MEDIUM";

export function reconciliationPriority(reason: PaymentReconciliationReasonCode): ReconciliationPriorityCode {
  switch (reason) {
    case "PROVIDER_REFERENCE_CONFLICT":
    case "CONFLICTING_PROVIDER_STATUS":
    case "AMOUNT_MISMATCH":
    case "MERCHANT_MISMATCH":
    case "APPLICATION_FAILURE_AFTER_VERIFICATION":
      return "CRITICAL";
    case "UNKNOWN_OUTCOME":
    case "CREDENTIAL_VERSION_MISMATCH":
    case "PROVIDER_CONFIRMATION_UNAVAILABLE":
    case "UNRECOGNIZED_PROVIDER_STATUS":
      return "HIGH";
    case "OUT_OF_ORDER_EVENT":
    case "STALE_PROCESSING_ATTEMPT":
      return "MEDIUM";
  }
}

export function reconciliationSummary(
  reason: PaymentReconciliationReasonCode,
  provider: PaymentProviderCode = "PAYSTACK",
): string {
  const label = provider === "PAYFAST" ? "Historical PayFast" : "Paystack";
  switch (reason) {
    case "UNKNOWN_OUTCOME":
      return `${label} outcome requires verification before confirming or failing the payment.`;
    case "CREDENTIAL_VERSION_MISMATCH":
      return `${label} event could not be matched to an active credential version.`;
    case "PROVIDER_CONFIRMATION_UNAVAILABLE":
      return `${label} verification confirmation was unavailable and must be reconciled.`;
    case "CONFLICTING_PROVIDER_STATUS":
      return `${label} reported conflicting terminal statuses for the same payment.`;
    case "OUT_OF_ORDER_EVENT":
      return `${label} event arrived after a conflicting terminal local state.`;
    case "AMOUNT_MISMATCH":
      return `${label} transaction amount does not match the authoritative order amount.`;
    case "MERCHANT_MISMATCH":
      return `${label} merchant or account identifier does not match active configuration.`;
    case "PROVIDER_REFERENCE_CONFLICT":
      return `${label} reference conflicts with an already recorded payment attempt.`;
    case "UNRECOGNIZED_PROVIDER_STATUS":
      return `${label} returned an unrecognized payment status requiring manual review.`;
    case "APPLICATION_FAILURE_AFTER_VERIFICATION":
      return `${label} payment passed verification, but local order/ledger application failed.`;
    case "STALE_PROCESSING_ATTEMPT":
      return `${label} payment attempt remained processing past the recovery threshold.`;
  }
}
