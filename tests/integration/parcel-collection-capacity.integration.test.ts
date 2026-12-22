import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";
import { assertCollectionSlotAvailable } from "@/lib/client-platform/collection-schedule.server";
import { COLLECTION_SLOT_MS } from "@/lib/client-platform/collection-schedule";
import { INITIAL_DELIVERY } from "@/lib/client-platform/initial-delivery";

it("reserves exactly one real PostgreSQL collection slot under competing quote transactions", async () => {
  requireDisposableStoreSettlementDatabase();
  const marker = randomUUID();
  const customer = await prisma.user.create({ data: { email: `${marker}@example.test`, role: "CUSTOMER", status: "ACTIVE" } });
  const operator = await prisma.user.create({ data: { email: `admin-${marker}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" } });
  const region = await prisma.deliveryRegion.create({ data: { name: "Disposable scheduled collection", slug: `collection-${marker}`, active: true, province: "Gauteng" } });
  const stableKey = "CLIENT_COLLECT_" + marker.replaceAll("-", "").slice(0, 12).toUpperCase();
  const now = new Date();
  const schedule = { weekdays: [1, 2, 3, 4, 5, 6, 7], opens: "00:00", closes: "24:00", capacityPerSlot: 1, leadHours: 1, advanceDays: 7, closedDates: [] };
  const definition = await prisma.deliveryServiceDefinition.create({ data: {
    stableKey, versionNumber: 1, displayName: "Disposable schedule", status: "ACTIVE",
    effectiveFrom: new Date(now.getTime() - 60_000), createdByUserId: operator.id,
    pricingPolicy: { ...INITIAL_DELIVERY[0], stableKey, regionIds: [region.id], collectionSchedule: schedule },
  } });
  const requested = new Date(Math.ceil((now.getTime() + 48 * 3_600_000) / COLLECTION_SLOT_MS) * COLLECTION_SLOT_MS);
  const quotes = await Promise.all([1, 2].map(index => prisma.pricingQuote.create({ data: {
    ownerType: "CUSTOMER", ownerId: customer.id, deliveryType: "PARCEL_DOCUMENT", currency: "ZAR",
    calculationVersion: "client-delivery-v1", inputHash: `${marker}-${index}`, distanceMeters: 1000,
    rawDistanceKm: "1.0000", billableDistanceKm: "1.0000", subtotal: "89.00", taxRate: "0.0000", taxAmount: "0.00", total: "89.00",
    inputSnapshot: {}, ruleSnapshot: { serviceKey: stableKey, configurationId: definition.id }, regionSnapshot: {}, taxSnapshot: {},
    originRegionId: region.id, destinationRegionId: region.id, expiresAt: new Date(now.getTime() + 60_000),
  } })));
  const attempts = await Promise.allSettled(quotes.map((quote, index) => prisma.$transaction(async tx => {
    const claimed = await tx.pricingQuote.updateMany({ where: { id: quote.id, status: "ACTIVE" }, data: { status: "USED", usedAt: now } });
    expect(claimed.count).toBe(1);
    await assertCollectionSlotAvailable(tx, quote, requested, false, now);
    return tx.order.create({ data: { orderNumber: `SLOT-${marker}-${index}`, source: "CUSTOMER", status: "PENDING", deliveryType: "PARCEL_DOCUMENT", customerId: customer.id, pricingQuoteId: quote.id, scheduledFor: requested, priceEstimate: "89.00" } });
  }, { timeout: 15_000 })));
  expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const loser = attempts.find(result => result.status === "rejected");
  expect(loser).toMatchObject({ status: "rejected", reason: { code: "COLLECTION_SLOT_FULL" } });
  expect(await prisma.order.count({ where: { pricingQuoteId: { in: quotes.map(quote => quote.id) } } })).toBe(1);
  expect(await prisma.pricingQuote.count({ where: { id: { in: quotes.map(quote => quote.id) }, status: "ACTIVE" } })).toBe(1);
  // Release the fixture slot without altering existing order/quote history.
  const successful = attempts.find(result => result.status === "fulfilled");
  if (successful?.status === "fulfilled") await prisma.order.update({ where: { id: successful.value.id }, data: { status: "CANCELLED" } });
  await prisma.deliveryServiceDefinition.update({ where: { id: definition.id }, data: { status: "RETIRED", effectiveTo: new Date() } });
  await prisma.deliveryRegion.update({ where: { id: region.id }, data: { active: false } });
});
