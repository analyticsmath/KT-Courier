// Only offer replacement drafts for previously shipped standard messages.
// Custom wording and published history stay with their existing owners.
const previousBodies = new Set<string>([
  "Your order {{orderNumber}} has been assigned to a courier driver. We will share another update when the parcel is collected. Follow the verified delivery information in your KT Couriers account.",
  "Your parcel for order {{orderNumber}} has been collected from the store by our courier. We will keep you informed as its delivery status changes.",
  "The parcel for order {{orderNumber}} is moving through the KT Couriers delivery process. Check the tracking page for the latest available information. Timing may change as delivery progresses.",
  "Our courier recorded an attempted delivery for order {{orderNumber}}. The delivery is not marked complete. Check your account for its latest status and any available next steps.",
  "Your delivery for order {{orderNumber}} is marked delivered. Open your account to review the delivery record and any proof of delivery available to you.",
  "We could not complete the delivery for order {{orderNumber}}. The delivery remains unresolved; review the recorded status in your account or contact KT Couriers about the next steps.",
  "Your email is verified. Your store is not yet live. Open Get started to complete your business contact, confirmed collection address and map pin, actual trading and collection hours, delivery setup, legal seller identity and private supporting document. Unregistered sole traders are welcome. Then add stock, product photos, prices and parcel dimensions. Submit for the required independent review. Get started shows what you can complete and what KT Couriers must approve; don’t send identity documents by email.",
  "Your courier booking {{orderNumber}} has been received and is awaiting verified payment. Please complete payment by {{paymentDeadline}} so the booking is not cancelled.",
  "Your driver recorded receipt of R{{amount}} in cash for order {{orderNumber}}. This confirms cash collection; delivery completion and proof of delivery are recorded separately.",
  "Your payment attempt for booking {{orderNumber}} did not complete. Check the booking and retry payment by {{paymentDeadline}}.",
  "Your marketplace order {{orderNumber}} has been placed with the participating stores. Stores will review the items and we will share status updates as each order progresses. Keep this reference when contacting KT Couriers.",
  "A customer placed order {{orderNumber}} with your store. Sign in to review the items, confirm availability and begin preparation in your store dashboard.",
  "Store order {{orderNumber}}: {{status}}. Keep this reference when contacting KT Couriers for assistance.",
  "Payment {{paymentReference}} for R{{amount}} has been verified. Keep this reference when contacting KT Couriers for assistance.",
  "Payment {{paymentReference}}: {{status}}. Keep this reference when contacting KT Couriers for assistance.",
  "Refund {{refundReference}} for R{{amount}}: {{status}}. Keep this reference when contacting KT Couriers for assistance.",
  "Delivery {{reference}} has a recorded assignment status of {{status}}. Check your driver account for its current availability.",
  "Withdrawal {{reference}} has a recorded status of {{status}}. View your wallet for its current status; this message is not a bank settlement receipt.",
  "Earning {{reference}} has a recorded status of {{status}}. View your earnings account for current balances; earnings are not a bank payout.",
  "Your store {{storeName}} requires checkout setup or repair: {{reason}}. Open Get started in your KT Couriers vendor dashboard to see the current requirements and request a new checkout review. If already resolved, no further action is needed.",
]);
export function hasPreviousStandardCopy(body: string | null | undefined) {
  return !!body && previousBodies.has(body);
}
