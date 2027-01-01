import { describe, expect, it, vi } from "vitest";
import { createNotificationMemoryDb } from "./helpers/in-memory-notification-db";
import { prepareRequiredDomainNotifications, reviewRequiredDomainNotification } from "@/lib/notifications/required-domain-configuration";
import { prepareCustomerOrderNotifications } from "@/lib/notifications/customer-order-configuration";
import { requiredDomainNotificationDefinitions } from "@/lib/notifications/required-domain-definitions";

describe("reconcile notification governance drafts", () => {
  it.each(["COURIER_CASH_COLLECTED", "COURIER_CASH_COLLECTION_FAILED", "ORDER_CONFIRMED"])("prepares one eligible route draft for %s, never activates it", async eventType => {
    const db = createNotificationMemoryDb();
    const prepare = async () => { await prepareCustomerOrderNotifications(db); await prepareRequiredDomainNotifications(db); };
    const definition = requiredDomainNotificationDefinitions.find(entry => entry.eventType === eventType)!;
    await prepare();
    const route = db.__state.notificationEventRoute.find((row: { key: string }) => row.key === definition.routeKey);
    const versions = () => db.__state.notificationEventRouteVersion.filter((row: { routeId: string }) => row.routeId === route.id);
    expect(versions()).toHaveLength(0);
    await reviewRequiredDomainNotification(db, eventType, "APPROVE_TEMPLATE", "reviewer");
    await reviewRequiredDomainNotification(db, eventType, "APPROVE_RECIPIENT_POLICY", "reviewer");
    await prepare();
    expect(versions()).toHaveLength(0); // approval is not publication
    await reviewRequiredDomainNotification(db, eventType, "PUBLISH_TEMPLATE", "publisher");
    await prepare(); await prepare();
    expect(versions()).toHaveLength(1);
    expect(versions()[0]).toMatchObject({ status: "DRAFT" });
    expect(versions()[0].activatedAt).toBeFalsy();
    expect(versions()[0].approvedByUserId).toBeFalsy();
    await reviewRequiredDomainNotification(db, eventType, "PREPARE_ROUTE", "operator");
    expect(versions()).toHaveLength(1);
    expect(db.__state.notificationDelivery).toHaveLength(0);
    await reviewRequiredDomainNotification(db, eventType, "APPROVE_ROUTE", "reviewer");
    await reviewRequiredDomainNotification(db, eventType, "ACTIVATE_ROUTE", "publisher");
    await prepare();
    expect(versions()).toHaveLength(1);
    expect(versions()[0]).toMatchObject({ status: "ACTIVE" });
  });
});

it("offers a new standard payment draft once and preserves the published message and custom copy", async () => {
  const db = createNotificationMemoryDb();
  await prepareRequiredDomainNotifications(db);
  const versions = (event: string) => {
    const def = requiredDomainNotificationDefinitions.find(entry => entry.eventType === event)!;
    const template = db.__state.notificationTemplate.find((row: { key: string }) => row.key === def.templateKey);
    return db.__state.notificationTemplateVersion.filter((row: { templateId: string }) => row.templateId === template.id);
  };
  const prior = versions("PAYMENT_SUCCEEDED_VERIFIED")[0];
  const custom = versions("REFUND_STATUS_CHANGED")[0];
  Object.assign(prior, { status: "PUBLISHED", plainTextTemplate: "Payment {{paymentReference}} for R{{amount}} has been verified. Keep this reference when contacting KT Couriers for assistance." });
  Object.assign(custom, { status: "PUBLISHED", plainTextTemplate: "Custom refund update" });
  await prepareRequiredDomainNotifications(db);
  await prepareRequiredDomainNotifications(db);
  expect(versions("PAYMENT_SUCCEEDED_VERIFIED")).toHaveLength(2);
  expect(prior.status).toBe("PUBLISHED");
  expect(versions("REFUND_STATUS_CHANGED")).toHaveLength(1);
});

it("reads an unchanged domain catalog in batches without one lookup per event", async () => {
  const db = createNotificationMemoryDb();
  await prepareRequiredDomainNotifications(db);
  const models = [db.notificationCategory, db.notificationTemplate, db.notificationTemplateVersion,
    db.notificationTemplateVariable, db.notificationRecipientPolicyVersion, db.notificationEventRoute, db.notificationEventRouteVersion];
  const bulk = models.map(model => vi.spyOn(model, "findMany"));
  const individual = models.flatMap(model => [vi.spyOn(model, "findUnique"), vi.spyOn(model, "findFirst")]);
  await prepareRequiredDomainNotifications(db);
  for (const read of bulk) expect(read).toHaveBeenCalledTimes(1);
  for (const read of individual) expect(read).not.toHaveBeenCalled();
});

it("replaces a retired booking template once without republishing or changing the retired version", async () => {
  const db = createNotificationMemoryDb();
  await prepareCustomerOrderNotifications(db);
  const first = db.__state.notificationTemplateVersion[0];
  first.status = "RETIRED";
  await prepareCustomerOrderNotifications(db);
  await prepareCustomerOrderNotifications(db);
  const versions = db.__state.notificationTemplateVersion.filter((row: { templateId: string }) => row.templateId === first.templateId);
  expect(versions.map((row: { status: string }) => row.status)).toEqual(["RETIRED", "UNDER_REVIEW"]);
  expect(db.__state.notificationEventRouteVersion).toHaveLength(0);
  expect(db.__state.notificationDelivery).toHaveLength(0);
});

it.each([prepareCustomerOrderNotifications, prepareRequiredDomainNotifications])("rejects a route linked to another event (%#)", async prepare => {
  const db = createNotificationMemoryDb();
  await prepare(db);
  db.__state.notificationEventRoute[0].sourceEventType = "OTHER_EVENT";
  await expect(prepare(db)).rejects.toMatchObject({ code: "CLIENT_NOTIFICATION_ROUTE_CONFLICT" });
});
