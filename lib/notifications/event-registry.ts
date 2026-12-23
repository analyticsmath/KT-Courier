/**
 * Registry is intentionally limited to event families already emitted by the
 * repository. It is configuration input for category/route setup, not a second
 * delivery implementation.
 */
export const PHASE27_EVENT_REGISTRY = [
  { sourceAuthority: "ACCOUNT", eventType: "ACCOUNT_EMAIL_VERIFIED", categoryKey: "ACCOUNT_WELCOME", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "ACCOUNT", eventType: "STORE_EMAIL_VERIFIED", categoryKey: "ACCOUNT_WELCOME", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "LEGACY_ORDER", eventType: "ORDER_CONFIRMED", categoryKey: "ORDER_CONFIRMATION", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "LEGACY_ORDER", eventType: "ORDER_STATUS_CHANGED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_BOOKING_PENDING_PAYMENT", categoryKey: "ORDER_CONFIRMATION", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_PAYMENT_CONFIRMED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_ACCEPTED", categoryKey: "ORDER_CONFIRMATION", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_CASH_COLLECTED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_CASH_COLLECTION_FAILED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_PAYMENT_FAILED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_COLLECTION_RESCHEDULED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "COURIER_ORDER", eventType: "COURIER_UNPAID_CANCELLED", categoryKey: "ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "LEGACY_ORDER", eventType: "DELIVERY_OTP_ISSUED", categoryKey: "DELIVERY_SECURITY", purpose: "SECURITY" },
  { sourceAuthority: "AUTHENTICATION_SECURITY", eventType: "EMAIL_VERIFICATION_OTP", categoryKey: "ACCOUNT_SECURITY", purpose: "SECURITY" },
  { sourceAuthority: "AUTHENTICATION_SECURITY", eventType: "GUEST_CHECKOUT_EMAIL_VERIFICATION_OTP", categoryKey: "ACCOUNT_SECURITY", purpose: "SECURITY" },
  { sourceAuthority: "AUTHENTICATION_SECURITY", eventType: "PASSWORD_RESET", categoryKey: "ACCOUNT_SECURITY", purpose: "SECURITY" },
  { sourceAuthority: "AUTHENTICATION_SECURITY", eventType: "PASSWORD_CHANGED", categoryKey: "ACCOUNT_SECURITY", purpose: "SECURITY" },
  { sourceAuthority: "AUTHENTICATION_SECURITY", eventType: "DELIVERY_OTP", categoryKey: "DELIVERY_SECURITY", purpose: "SECURITY" },
  { sourceAuthority: "SUBSCRIPTIONS", eventType: "SUBSCRIPTION_ACTIVATED", categoryKey: "SUBSCRIPTION_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "SUBSCRIPTIONS", eventType: "SUBSCRIPTION_CANCELLATION_SCHEDULED", categoryKey: "SUBSCRIPTION_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "PROMOTERS", eventType: "PROMOTER_APPLICATION_SUBMITTED", categoryKey: "PROMOTER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "PROMOTERS", eventType: "PROMOTER_RECONCILIATION_REQUIRED", categoryKey: "RECONCILIATION_REQUIRED", purpose: "OPERATIONAL" },
  { sourceAuthority: "STORE_ORDERS", eventType: "STORE_ORDER_ACCEPTED", categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "STORE_ORDERS", eventType: "STORE_ORDER_REJECTED", categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "STORE_ORDERS", eventType: "STORE_ORDER_READY_FOR_HANDOFF", categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "STORE_ORDERS", eventType: "DELIVERY_ORDER_CREATED", categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "STORE_ORDERS", eventType: "COURIER_ORDER_BRIDGED", categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "STORE_ORDERS", eventType: "STORE_ORDER_RECEIVED", categoryKey: "STORE_ORDER_RECEIVED", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "MARKETPLACE", eventType: "MARKETPLACE_ORDER_CONFIRMED", categoryKey: "MARKETPLACE_ORDER_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "PAYMENT", eventType: "PAYMENT_SUCCEEDED_VERIFIED", categoryKey: "PAYMENT_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "PAYMENT", eventType: "PAYMENT_STATUS_CHANGED", categoryKey: "PAYMENT_STATUS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "REFUND", eventType: "REFUND_STATUS_CHANGED", categoryKey: "REFUND_STATUS", purpose: "TRANSACTIONAL" },
  ...["STORE_ORDER_TIMED_OUT", "PREPARATION_STARTED", "SUBSTITUTION_PROPOSED", "SUBSTITUTION_DECIDED", "SUBSTITUTION_EXPIRED_TO_REFUND", "STORE_ORDER_CANCELLATION_REQUESTED", "STORE_PICKUP_HANDOFF_VERIFIED"].map(eventType => ({ sourceAuthority: "STORE_ORDERS", eventType, categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" })),
  ...["COURIER_DRIVER_ASSIGNED", "COURIER_PICKED_UP", "COURIER_IN_TRANSIT", "COURIER_DELIVERY_ATTEMPTED", "COURIER_DELIVERED", "COURIER_FAILED"].map(eventType => ({ sourceAuthority: "STORE_ORDERS", eventType, categoryKey: "STORE_ORDER_STATUS", purpose: "TRANSACTIONAL" })),
  { sourceAuthority: "DISPATCH", eventType: "DRIVER_ASSIGNMENT_STATUS_CHANGED", categoryKey: "DRIVER_ASSIGNMENT_STATUS", purpose: "TRANSACTIONAL" },
  ...(["STORE", "DRIVER"] as const).map(owner => ({ sourceAuthority: "WITHDRAWAL", eventType: `${owner}_WITHDRAWAL_STATUS_CHANGED`, categoryKey: `${owner}_WITHDRAWAL_STATUS`, purpose: "TRANSACTIONAL" })),
  ...(["STORE", "DRIVER"] as const).map(owner => ({ sourceAuthority: `${owner}_EARNINGS`, eventType: `${owner}_EARNING_STATUS_CHANGED`, categoryKey: `${owner}_EARNING_STATUS`, purpose: "TRANSACTIONAL" })),
  { sourceAuthority: "STORE_READINESS", eventType: "STORE_CHECKOUT_READINESS_LOST", categoryKey: "STORE_CHECKOUT_READINESS", purpose: "TRANSACTIONAL" },
  { sourceAuthority: "CONVERSATION", eventType: "CONVERSATION_MESSAGE_RECEIVED", categoryKey: "CONVERSATION_MESSAGES", purpose: "TRANSACTIONAL" },
] as const;

export const KNOWN_NOTIFICATION_SOURCE_AUTHORITIES = ["ACCOUNT", "LEGACY_ORDER", "COURIER_ORDER", "AUTHENTICATION_SECURITY", "SUBSCRIPTIONS", "PROMOTERS", "STORE_ORDERS", "LEGACY_EMAIL_ADAPTER", "PAYMENT", "REFUND", "MARKETPLACE", "DISPATCH", "WITHDRAWAL", "STORE_EARNINGS", "DRIVER_EARNINGS", "CONVERSATION", "STORE_READINESS", "ADMIN_ALERT"] as const;
