import { currentMarketplacePaymentResult } from "@/lib/marketplace-checkout/marketplace-payment-resume";
import { describe, expect, it } from "vitest";
import { hasCurrentPaymentReservation } from "@/lib/marketplace-checkout/payment-reservation";
import { createPrismaMarketplacePaymentPreparationRepository } from "@/lib/marketplace-checkout/prisma-marketplace-payment-preparation.repository";

const hold = {
  checkoutId: "cart", paymentId: "pay", status: "PAYMENT_PENDING_HOLD", expiresAt: new Date(Date.now() + 60_000),
  commercialFingerprint: "evidence", consumedAt: null, releasedAt: null, paymentUncertainAt: null,
};
const checkout = {
  id: "cart", status: "PAYMENT_PENDING", acceptedFingerprint: "evidence", reservations: [hold],
  currency: "ZAR", grandTotal: "75.00", storeGroups: [{ groupTotal: "75.00" }],
};
const payment = {
  id: "pay", status: "REQUIRES_ACTION", provider: "PAYSTACK", metadata: { commercialFingerprint: "evidence" },
  attempts: [{ provider: "PAYSTACK", status: "REQUIRES_ACTION", checkoutActionType: "REDIRECT_GET",
    redirectUrl: "https://checkout.paystack.com/current", expiresAt: null }],
};

describe("hosted payment requires one current checkout reservation", () => {
  it("allows an initial reservation before payment creation and the matching bound hold afterwards", () => {
    const active = { ...hold, status: "ACTIVE", paymentId: null };
    expect(hasCurrentPaymentReservation({ ...checkout, status: "RESERVED", reservations: [active] }, null)).toBe(true);
    expect(hasCurrentPaymentReservation(checkout, payment)).toBe(true);
    expect(hasCurrentPaymentReservation(checkout, null)).toBe(false);
    expect(hasCurrentPaymentReservation(checkout, payment, hold.expiresAt)).toBe(false);
  });
  it.each([
    { checkoutId: "other" }, { paymentId: "other" }, { commercialFingerprint: "changed" },
    { status: "PAYMENT_UNCERTAIN" }, { consumedAt: new Date() }, { releasedAt: new Date() },
    { paymentUncertainAt: new Date() },
  ])("refuses inconsistent reservation evidence %j", change => {
    expect(hasCurrentPaymentReservation({ ...checkout, reservations: [{ ...hold, ...change }] }, payment)).toBe(false);
  });
  it("prevents ambiguous, expired or changed evidence from restoring an otherwise valid redirect", async () => {
    const read = (row: unknown) => createPrismaMarketplacePaymentPreparationRepository({
      marketplaceCheckout: { findUnique: async () => row },
    }).readCheckout("cart");
    const valid = { ...checkout, payment };
    expect((await read(valid))?.payment?.providerAction?.endpoint).toBe(payment.attempts[0].redirectUrl);
    for (const change of [
      { reservations: [hold, hold] }, { reservations: [{ ...hold, expiresAt: new Date(0) }] },
      { payment: { ...payment, metadata: { commercialFingerprint: "changed" } } },
      { payment: { ...payment, provider: "PAYFAST" } }, { payment: { ...payment, status: "SUCCEEDED" } },
    ]) expect((await read({ ...valid, ...change }))?.payment?.providerAction).toBeNull();
  });
});

it("rechecks the saved redirect after the reservation expires or payment succeeds", async () => {
  const result = { paymentReference: "PAY-1", paymentId: "pay", amount: "75.00", currency: "ZAR" as const,
    providerAction: { type: "REDIRECT_GET" as const, endpoint: payment.attempts[0].redirectUrl }, replayed: true };
  const replay = (data: unknown) => currentMarketplacePaymentResult(
    createPrismaMarketplacePaymentPreparationRepository({ marketplaceCheckout: { findUnique: async () => data } }),
    "cart", result,
  );
  const paid = { ...payment, publicReference: result.paymentReference };
  await expect(replay({ ...checkout, payment: paid })).resolves.toEqual(result);
  await expect(replay({ ...checkout, payment: paid, reservations: [] })).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
  await expect(replay({ ...checkout, status: "COMPLETED", payment: { ...paid, status: "SUCCEEDED", successLedgerJournalId: "journal" } }))
    .resolves.toMatchObject({ statusCheckRequired: true, providerAction: null });
});
