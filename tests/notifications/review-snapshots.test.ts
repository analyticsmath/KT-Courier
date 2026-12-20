import { describe, expect, it, vi } from "vitest";
import { requiredDomainNotificationDefinitions } from "@/lib/notifications/required-domain-definitions";
import { readNotificationReviews } from "@/lib/notifications/review-snapshots";

function reviewDatabase() {
  const domains = requiredDomainNotificationDefinitions;
  const find = <T>(data: T[]) => ({ findMany: vi.fn().mockResolvedValue(data) });
  return {
    notificationRecipientPolicyVersion: find(domains.map(d => ({
      key: d.recipientPolicyKey, id: d.recipientPolicyKey, versionNumber: 2, status: "APPROVED",
    }))),
    notificationTemplate: find(domains.map(d => ({ id: d.templateKey, key: d.templateKey }))),
    notificationEventRoute: find(domains.map(d => ({ id: d.routeKey, key: d.routeKey }))),
    notificationTemplateVersion: find(domains.map(d => ({
      templateId: d.templateKey, id: "template-" + d.eventType, versionNumber: 3, status: "PUBLISHED",
    }))),
    notificationEventRouteVersion: find(domains.map(d => ({
      routeId: d.routeKey, id: "route-" + d.eventType, versionNumber: 1, status: "DRAFT",
    }))),
  };
}

describe("notification review snapshots", () => {
  it("loads every event in five reads with its own template and route", async () => {
    const db = reviewDatabase();
    const reviews = await readNotificationReviews(db as never);
    expect(reviews.length).toBe(requiredDomainNotificationDefinitions.length);
    for (const table of Object.values(db)) expect(table.findMany).toHaveBeenCalledOnce();
    for (const { definition, policy, version, routeVersion } of reviews) {
      expect(policy?.key).toBe(definition.recipientPolicyKey);
      expect(version?.templateId).toBe(definition.templateKey);
      expect(routeVersion?.routeId).toBe(definition.routeKey);
    }
  });

  it("invalidates the page revision on a route replacement or removal", async () => {
    const db = reviewDatabase();
    const review = async () => (await readNotificationReviews(db as never, "COURIER_CASH_COLLECTED"))[0];
    const original = await review();
    db.notificationEventRouteVersion.findMany.mockResolvedValueOnce([
      { ...original.routeVersion, versionNumber: 2 },
    ]).mockResolvedValueOnce([]);
    expect((await review()).revision).not.toBe(original.revision);
    expect((await review()).revision).not.toBe(original.revision);
    expect(await readNotificationReviews(db as never, "UNKNOWN")).toEqual([]);
  });
});
