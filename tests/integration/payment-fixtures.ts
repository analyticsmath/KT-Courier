import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";

export const paymentPrisma = new PrismaClient();

export async function resetPaymentTables() {
  await paymentPrisma.$executeRawUnsafe('TRUNCATE TABLE "PaymentAttempt", "PaymentWebhookEvent", "PaymentReconciliationCase", "PaymentRefund", "Payment", "LedgerEntry", "LedgerJournal" CASCADE;');
}

export async function createPayableOrder(tag = randomUUID(), total = "115.00") {
  const gross = new Prisma.Decimal(total);
  const subtotal = gross.div("1.15").toDecimalPlaces(2);
  const tax = gross.minus(subtotal);
  const user = await paymentPrisma.user.create({ data: { email: `payment-${tag}@example.test`, role: "CUSTOMER", status: "ACTIVE", name: "Payment fixture" } });
  const quote = await paymentPrisma.pricingQuote.create({ data: {
    status: "USED", ownerType: "CUSTOMER", ownerId: user.id, deliveryType: "SAME_DAY", currency: "ZAR", calculationVersion: "phase10-fixture", inputHash: "a".repeat(64), distanceMeters: 1000,
    rawDistanceKm: "1.0000", billableDistanceKm: "1.0000", subtotal, taxRate: "0.1500", taxAmount: tax, total: gross,
    inputSnapshot: {}, ruleSnapshot: {}, regionSnapshot: {}, taxSnapshot: {}, expiresAt: new Date("2035-01-01"), usedAt: new Date(),
  } });
  const order = await paymentPrisma.order.create({ data: {
    orderNumber: `KT-PAY-${tag.slice(0, 12)}`, source: "CUSTOMER", status: "PENDING", deliveryType: "SAME_DAY", currency: "ZAR", customerId: user.id,
    priceEstimate: gross, pricingQuoteId: quote.id, pricingSubtotal: subtotal, pricingTaxAmount: tax, pricingTaxRate: "0.1500",
    pricingSnapshot: { quoteId: quote.id, calculationVersion: quote.calculationVersion },
  } });
  return { tag, user, quote, order };
}

export const testCallbackUrls = () => ({ returnUrl: "https://app.test/payments/paystack/return?payment=pay_fixture_reference", cancelUrl: "https://app.test/payments/paystack/return?payment=pay_fixture_reference", notificationUrl: "https://app.test/api/payments/paystack/webhook", returnRouteId: "paystack-return" as const, cancelRouteId: "paystack-cancel" as const, notificationRouteId: "paystack-webhook" as const });
