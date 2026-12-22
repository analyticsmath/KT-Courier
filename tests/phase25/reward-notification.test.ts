import type { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
const adminAlert = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ recordAdminAlertIntentInTx: adminAlert }));
import { recordRewardNotice } from "@/lib/promoters/reward-notification";
import { ADMIN_ALERT_EVENT_TYPES, ADMIN_ALERT_EVENT_ADMIN_LINKS, activeRecipientsForAdminAlertEvent } from "@/lib/settings/admin-alert-recipient-policy";

it("inbox notices are idempotent, owned by the recipient, and routed to the correct reward", async () => {
  const db = { notificationInboxItem: { upsert: vi.fn() } };
  const tx = db as unknown as Prisma.TransactionClient;
  await recordRewardNotice(tx, { phase: "released", reference: "PER-ONE", userId: "owner" });
  await recordRewardNotice(tx, { phase: "released", reference: "PER-ONE", userId: "owner" });
  const first = db.notificationInboxItem.upsert.mock.calls[0][0];
  expect(first).toEqual(db.notificationInboxItem.upsert.mock.calls[1][0]);
  expect(first.create).toMatchObject({ ownerUserId: "owner", actionRoute: "/promoter/earnings/PER-ONE", state: "UNREAD" });
  expect(first.create.body).not.toContain("bank payout");
  expect(adminAlert).toHaveBeenCalledWith(tx, expect.objectContaining({ eventType: "KT50_REWARD_RELEASED", aggregateReference: "PER-ONE" }));
});
it("exposes KT50 admin events to the role-filtered recipient policy", () => {
  const events = ["NEW_PROMOTER_APPLICATION", "KT50_REWARD_ACCRUED", "KT50_REWARD_RELEASED", "KT50_REWARD_REVERSED", "KT50_RECONCILIATION_REQUIRED"] as const;
  for (const event of events) {
    expect(ADMIN_ALERT_EVENT_TYPES).toContain(event);
    expect(ADMIN_ALERT_EVENT_ADMIN_LINKS[event]).toMatch(/^\/admin\//);
  }
  expect(typeof activeRecipientsForAdminAlertEvent).toBe("function");
});
