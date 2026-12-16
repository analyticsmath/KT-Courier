import { describe, expect, it } from "vitest";
import { isCurrentNotificationRouteVersion } from "@/lib/notifications/route-repair-policy";

const template = { id: "template-current", status: "PUBLISHED", approvedAt: new Date() };
const policy = { id: "policy-current", status: "APPROVED", approvedAt: new Date() };
const route = { status: "ACTIVE", templateVersionId: template.id, recipientPolicyVersionId: policy.id };

describe("notification route repair", () => {
  it.each(["DRAFT", "APPROVED", "ACTIVE"])("reuses current %s to avoid duplicate drafts", (status) => {
    expect(isCurrentNotificationRouteVersion({ ...route, status }, template, policy)).toBe(true);
  });
  it.each([
    { ...route, status: "RETIRED" },
    { ...route, templateVersionId: "old-template" },
    { ...route, recipientPolicyVersionId: "old-policy" },
    null,
  ])("requires a replacement for stale or absent routes", (candidate) => {
    expect(isCurrentNotificationRouteVersion(candidate, template, policy)).toBe(false);
  });
  it("rejects unpublished or unapproved dependencies", () => {
    expect(isCurrentNotificationRouteVersion(route, { ...template, status: "APPROVED" }, policy)).toBe(false);
    expect(isCurrentNotificationRouteVersion(route, template, { ...policy, approvedAt: null })).toBe(false);
  });
});
