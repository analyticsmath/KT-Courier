import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createNotificationMemoryDb } from "./helpers/in-memory-notification-db";
import { prepareRequiredDomainNotifications, reviewRequiredDomainNotification } from "@/lib/notifications/required-domain-configuration";
import { publishCustomerOrderIntent } from "@/lib/notifications/customer-order-publication";

describe("courier cash notifications", () => {
  async function fixture(collected = true, qa = false, receiptQa = qa) {
    const db = createNotificationMemoryDb({
      user: [{ id: "buyer", role: "CUSTOMER", email: "buyer@example.test", status: "ACTIVE", emailVerifiedAt: new Date() }],
    });
    const findVersion = db.notificationEventRouteVersion.findFirst;
    db.notificationEventRouteVersion.findFirst = async (args: { where: { routeId: string; activatedAt?: { not: null } } }) =>
      args.where.activatedAt
        ? db.__state.notificationEventRouteVersion.find((row: { routeId: string; activatedAt?: Date }) =>
            row.routeId === args.where.routeId && row.activatedAt)
        : findVersion(args);
    const sourceOperation = collected ? "collection:cash-op" : "cash-failure-op";
    const eventType = collected ? "COURIER_CASH_COLLECTED" : "COURIER_CASH_COLLECTION_FAILED";
    const event = {
      id: "cash-event", operationId: sourceOperation, actorUserId: "driver",
      eventType: collected ? "COLLECTED" : "COLLECTION_FAILED",
      safeReasonCode: collected ? null : "INSUFFICIENT_CASH",
      cashOnDelivery: {
        id: "cod", orderId: "order", publicReference: "COD-1", isQaAcceptance: qa,
        status: collected ? "COLLECTED" : "COLLECTION_FAILED", collectorDriverId: "driver-1",
        cashObligation: new Prisma.Decimal("89.50"),
        collectionOperationId: collected ? "cash-op" : null,
        collectionJournalId: collected ? "cash-journal" : null,
        collectedAt: collected ? new Date() : null,
        cashCollected: new Prisma.Decimal(collected ? "89.50" : "0.00"),
        order: { id: "order", customerId: "buyer", orderNumber: "KT-1", isQaAcceptance: qa },
      },
    };
    db.cashOnDeliveryEvent = { findUnique: vi.fn(async (args: { where: { operationId: string } }) =>
      args.where.operationId === sourceOperation ? event : null) };
    const journal = {
      id: "cash-journal", type: "GENERAL", currency: "ZAR",
      idempotencyKey: "cod-collect:cash-op", sourceReference: "COD:COD-1:COLLECTION",
      correlationId: "COD-1", totalDebits: new Prisma.Decimal("89.50"),
      totalCredits: new Prisma.Decimal("89.50"), reversalJournal: null as { id: string } | null, reversalOfJournalId: null,
      entries: [
        {direction: "DEBIT", lineCode: "DRIVER_CASH_CUSTODY", amount: new Prisma.Decimal("89.50"),
          account: {code: "DRIVER-COD-CASH-DRIVER1", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR",
            wallet: {ownerType: "DRIVER", ownerId: "driver-1", isQaIsolated: receiptQa}}},
        {direction: "CREDIT", lineCode: "CUSTOMER_FUNDS_HELD", amount: new Prisma.Decimal("89.50"),
          account: {code: receiptQa ? "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR" : "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR",
            purpose: "HELD", category: "LIABILITY", currency: "ZAR",
            wallet: {ownerType: "PLATFORM", ownerId: receiptQa ? "platform-sandbox-acceptance" : "platform", isQaIsolated: receiptQa}}},
      ],
    };
    db.ledgerJournal = { findUnique: vi.fn(async () => journal) };
    await prepareRequiredDomainNotifications(db);
    for (const action of ["APPROVE_RECIPIENT_POLICY", "APPROVE_TEMPLATE", "PUBLISH_TEMPLATE", "PREPARE_ROUTE", "APPROVE_ROUTE", "ACTIVATE_ROUTE"] as const) {
      await reviewRequiredDomainNotification(db, eventType, action,
        ["PUBLISH_TEMPLATE", "ACTIVATE_ROUTE"].includes(action) ? "publisher" : "reviewer");
    }
    await db.notificationEventIntent.create({ data: {
      id: "intent", sourceAuthority: "COURIER_ORDER", eventType, aggregateReference: "order",
      operationId: `courier-cash:${sourceOperation}`,
      safePayload: { sourceEventOperationId: sourceOperation, customerUserId: "attacker", amount: "9999.00", email: "attacker@example.test" },
    } });
    return { db, event, journal };
  }

  it("publishes the recorded cash amount to its customer once without claiming delivery or bank settlement", async () => {
    const { db } = await fixture();
    expect(await publishCustomerOrderIntent(db, "intent")).toBe("PUBLISHED");
    expect(await publishCustomerOrderIntent(db, "intent")).toBe("SKIPPED");
    expect(db.__state.notificationInboxItem).toEqual([expect.objectContaining({
      ownerUserId: "buyer", body: expect.stringContaining("R89.50"),
    })]);
    expect(db.__state.notificationInboxItem[0].body).toContain("recorded separately");
    expect(db.__state.notificationInboxItem[0].body).not.toContain("9999");
    expect(db.__state.notificationDelivery.filter((row: { channel: string }) => row.channel === "EMAIL"))
      .toEqual([expect.objectContaining({ recipientUserId: "buyer", status: "QUEUED" })]);
  });

  it("reports an unsuccessful collection without inventing a receipt or cash amount", async () => {
    const { db } = await fixture(false);
    expect(await publishCustomerOrderIntent(db, "intent")).toBe("PUBLISHED");
    expect(db.__state.notificationInboxItem[0].body).toContain("could not complete cash collection");
    expect(db.__state.notificationInboxItem[0].body).not.toContain("9999");
    expect(db.ledgerJournal.findUnique).not.toHaveBeenCalled();
  });

  it("rejects an event from another order without notifying its customer", async () => {
    const { db, event } = await fixture();
    event.cashOnDelivery.orderId = "another-order";
    expect(await publishCustomerOrderIntent(db, "intent")).toBe("RECONCILIATION");
    expect(db.__state.notificationDelivery).toHaveLength(0);
    expect(db.__state.notificationInboxItem).toHaveLength(0);
  });

  it("does not confirm cash when its custody journal has been reversed", async () => {
    const { db, journal } = await fixture();
    journal.reversalJournal = { id: "reversal" };
    expect(await publishCustomerOrderIntent(db, "intent")).toBe("RECONCILIATION");
    expect(db.__state.notificationDelivery).toHaveLength(0);
  });

  it("publishes only a matching isolated QA collection, never a commercial receipt for QA", async () => {
    const qa = await fixture(true, true);
    expect(await publishCustomerOrderIntent(qa.db, "intent")).toBe("PUBLISHED");
    const wrongLane = await fixture(true, true, false);
    expect(await publishCustomerOrderIntent(wrongLane.db, "intent")).toBe("RECONCILIATION");
    expect(wrongLane.db.__state.notificationDelivery).toHaveLength(0);
  });

  it("does not confirm cash when the journal belongs to another collection", async () => {
    const { db, journal } = await fixture();
    journal.idempotencyKey = "cod-collect:another-operation";
    expect(await publishCustomerOrderIntent(db, "intent")).toBe("RECONCILIATION");
    expect(db.__state.notificationDelivery).toHaveLength(0);
  });
});
