import type { Prisma } from "@prisma/client";

type Reservation = {
  checkoutId: string;
  status: string;
  expiresAt: Date;
  paymentId: string | null;
  commercialFingerprint: string;
  releasedAt: Date | null;
  consumedAt: Date | null;
  paymentUncertainAt: Date | null;
};

export const currentPaymentReservationQuery = {
  where: { status: { in: ["ACTIVE", "PAYMENT_PENDING_HOLD", "PAYMENT_UNCERTAIN"] } },
  // Fetch a second match so ambiguous holds cannot masquerade as a single one.
  take: 2,
} satisfies Prisma.MarketplaceInventoryReservationFindManyArgs;

/** Only governs new hosted checkout and redirects. Always reconcile incoming receipts. */
export function hasCurrentPaymentReservation(
  checkout: { id: string; status: string; acceptedFingerprint: string | null; reservations: readonly Reservation[] },
  payment: { id: string; metadata: unknown } | null,
  now = new Date(),
) {
  const [hold] = checkout.reservations;
  if (!hold || checkout.reservations.length !== 1 || !checkout.acceptedFingerprint ||
    hold.checkoutId !== checkout.id || hold.commercialFingerprint !== checkout.acceptedFingerprint ||
    hold.consumedAt || hold.releasedAt || hold.paymentUncertainAt || !(hold.expiresAt > now)) return false;
  if (!payment) {
    return !hold.paymentId && hold.status === "ACTIVE" && ["RESERVED", "PAYMENT_PREPARING"].includes(checkout.status);
  }
  const evidence = payment.metadata;
  return checkout.status === "PAYMENT_PENDING" && hold.status === "PAYMENT_PENDING_HOLD" &&
    hold.paymentId === payment.id && typeof evidence === "object" && evidence !== null &&
    "commercialFingerprint" in evidence && evidence.commercialFingerprint === checkout.acceptedFingerprint;
}
