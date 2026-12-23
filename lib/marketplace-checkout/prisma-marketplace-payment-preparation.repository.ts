import { currentPaymentReservationQuery, hasCurrentPaymentReservation } from "./payment-reservation";
import { currentHostedRedirect, latestPaymentAttemptQuery } from "@/lib/marketplace-checkout/marketplace-payment-resume";
/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma generation is deferred by the Phase 20 validation boundary. */
import { assertMarketplacePaymentPlanTotals } from "./payment-plan";
import { prisma } from "@/lib/db/prisma";
import type { MarketplacePaymentPreparationRepository } from "@/lib/marketplace-checkout/marketplace-payment-preparation.service";

const money = (value: any) => typeof value === "string" ? value : value?.toFixed?.(2) ?? "0.00";

/** Concrete Phase 10/11 checkout-payment repository; no fabricated courier order is used. */
export function createPrismaMarketplacePaymentPreparationRepository(database: any = prisma): MarketplacePaymentPreparationRepository {
  const db = database;
  return Object.freeze({
    readCheckout: async (reference) => {
      const checkout = await db.marketplaceCheckout.findUnique({ where: { publicReference: reference }, include: { storeGroups: true, payment: { include: { attempts: latestPaymentAttemptQuery } }, reservations: currentPaymentReservationQuery } });
      if (!checkout) return null;
      const reservationActive = hasCurrentPaymentReservation(checkout, checkout.payment);
      const providerAction = reservationActive ? currentHostedRedirect(checkout.payment) : null;
      assertMarketplacePaymentPlanTotals({ grandTotal: money(checkout.grandTotal), digitalRequired: checkout.digitalRequired == null ? null : money(checkout.digitalRequired), cashRequired: money(checkout.cashRequired), groups: checkout.storeGroups.map((g: any) => ({ ...g, groupTotal: money(g.groupTotal) })) });
      return Object.freeze({ id: checkout.id, publicReference: checkout.publicReference, customerUserId: checkout.customerUserId, guestAccessTokenHash: checkout.guestAccessTokenHash, status: checkout.status, grandTotal: money(checkout.grandTotal), digitalRequired: money(checkout.digitalRequired ?? checkout.grandTotal), cashRequired: money(checkout.cashRequired), currency: checkout.currency, acceptedFingerprint: checkout.acceptedFingerprint, payment: checkout.payment ? { id: checkout.payment.id, publicReference: checkout.payment.publicReference, amount: money(checkout.payment.amount), currency: checkout.payment.currency, fingerprint: (checkout.payment.metadata as { commercialFingerprint?: string } | null)?.commercialFingerprint ?? null, status: checkout.payment.status, provider: checkout.payment.provider, successLedgerJournalId: checkout.payment.successLedgerJournalId, latestAttemptNumber: checkout.payment.latestAttemptNumber, providerAction, metadata: (checkout.payment.metadata as Record<string, unknown> | null) ?? null } : null, reservationActive });
    },
  });
}
