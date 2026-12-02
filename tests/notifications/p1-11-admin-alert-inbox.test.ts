import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UserRole } from "@/types/db";

const mocks = vi.hoisted(() => ({
  intentUpsert: vi.fn(),
  intentUpdate: vi.fn(),
  userFindMany: vi.fn(),
  userFindUnique: vi.fn(),
  inboxUpsert: vi.fn(),
  inboxCount: vi.fn(),
  inboxFindMany: vi.fn(),
  settingFindUnique: vi.fn(),
  categoryFindMany: vi.fn(),
  prefFindMany: vi.fn(),
  permissionHas: vi.fn(),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    notificationEventIntent: {
      upsert: mocks.intentUpsert,
      update: mocks.intentUpdate,
    },
    user: {
      findMany: mocks.userFindMany,
      findUnique: mocks.userFindUnique,
    },
    notificationInboxItem: {
      upsert: mocks.inboxUpsert,
      count: mocks.inboxCount,
      findMany: mocks.inboxFindMany,
    },
    systemSetting: {
      findUnique: mocks.settingFindUnique,
    },
    notificationCategory: { findMany: mocks.categoryFindMany },
    notificationPreference: { findMany: mocks.prefFindMany },
  },
}));

vi.mock("@/lib/auth/permissions", () => ({
  hasPermission: mocks.permissionHas,
}));

import {
  DEFAULT_ADMIN_PERMISSION_KEYS,
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSION_KEYS,
} from "@/lib/auth/permission-keys";
import { getProtectedNotificationProjection } from "@/lib/protected-presentation/notification-projection";
import {
  dispatchAdminAlertsForEvent,
  recordAdminAlertIntentInTx,
} from "@/lib/notifications/admin-alert-dispatch.service";

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

describe("P1-11 Admin & SuperAdmin dashboard alert inbox closure (DEF-11)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("grants own-inbox read, read-state, and preference permissions to ADMIN and SUPER_ADMIN without polluting DEFAULT_ADMIN_PERMISSION_KEYS", () => {
    expect(DEFAULT_ADMIN_PERMISSION_KEYS).not.toContain(PERMISSIONS.NOTIFICATION_READ_OWN);
    for (const role of [UserRole.ADMIN, UserRole.SUPER_ADMIN]) {
      const defaults = ROLE_DEFAULT_PERMISSION_KEYS[role] ?? [];
      expect(defaults).toContain(PERMISSIONS.NOTIFICATION_READ_OWN);
      expect(defaults).toContain(PERMISSIONS.NOTIFICATION_MANAGE_OWN_READ_STATE);
      expect(defaults).toContain(PERMISSIONS.NOTIFICATION_MANAGE_OWN_PREFERENCES);
    }
  });

  it("materializes deduplicated NotificationInboxItem alerts for all active ADMIN and SUPER_ADMIN users in recordAdminAlertIntentInTx", async () => {
    const tx = {
      notificationEventIntent: { upsert: mocks.intentUpsert },
      user: { findMany: mocks.userFindMany },
      notificationInboxItem: { upsert: mocks.inboxUpsert },
    };

    mocks.intentUpsert.mockResolvedValueOnce({
      id: "intent_1",
      operationId: "admin-alert:PARCEL_ORDER_PAID:KT-2026-1001",
      safePayload: { kind: "DOMAIN_EVENT", dispatchedAt: null },
    });
    mocks.userFindMany.mockResolvedValueOnce([
      { id: "usr_admin_1", role: UserRole.ADMIN },
      { id: "usr_super_1", role: UserRole.SUPER_ADMIN },
    ]);
    mocks.inboxUpsert.mockResolvedValue({});

    await recordAdminAlertIntentInTx(tx as never, {
      eventType: "PARCEL_ORDER_PAID",
      aggregateReference: "KT-2026-1001",
      title: "Parcel order paid (KT-2026-1001)",
      summary: "Digital payment confirmed in ledger for KT-2026-1001.",
      adminPath: "/admin/orders",
    });

    expect(mocks.userFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "ACTIVE",
          role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
        }),
      }),
    );
    expect(mocks.inboxUpsert).toHaveBeenCalledTimes(2);
    expect(mocks.inboxUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "admin-inbox:admin-alert:PARCEL_ORDER_PAID:KT-2026-1001:usr_admin_1" },
        create: expect.objectContaining({
          ownerUserId: "usr_admin_1",
          title: "Parcel order paid (KT-2026-1001)",
          actionRoute: "/admin/orders",
          state: "UNREAD",
        }),
      }),
    );
    expect(mocks.inboxUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "admin-inbox:admin-alert:PARCEL_ORDER_PAID:KT-2026-1001:usr_super_1" },
        create: expect.objectContaining({
          ownerUserId: "usr_super_1",
          actionRoute: "/admin/orders",
          state: "UNREAD",
        }),
      }),
    );
  });

  it("paginates active ADMIN and SUPER_ADMIN recipients past 100 users without truncation", async () => {
    const tx = {
      notificationEventIntent: { upsert: mocks.intentUpsert },
      user: { findMany: mocks.userFindMany },
      notificationInboxItem: { upsert: mocks.inboxUpsert },
    };
    const firstPage = Array.from({ length: 100 }, (_, idx) => ({
      id: `usr_admin_${String(idx + 1).padStart(3, "0")}`,
      role: idx % 5 === 0 ? UserRole.SUPER_ADMIN : UserRole.ADMIN,
    }));
    const secondPage = [
      { id: "usr_admin_101", role: UserRole.ADMIN },
      { id: "usr_super_102", role: UserRole.SUPER_ADMIN },
    ];

    mocks.intentUpsert.mockResolvedValueOnce({
      id: "intent_paginated",
      operationId: "admin-alert:PARCEL_ORDER_PAID:KT-2026-1002",
      safePayload: { kind: "DOMAIN_EVENT", dispatchedAt: null },
    });
    mocks.userFindMany
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);
    mocks.inboxUpsert.mockResolvedValue({});

    await recordAdminAlertIntentInTx(tx as never, {
      eventType: "PARCEL_ORDER_PAID",
      aggregateReference: "KT-2026-1002",
      title: "Parcel order paid (KT-2026-1002)",
      summary: "Digital payment confirmed in ledger for KT-2026-1002.",
      adminPath: "/admin/orders",
    });

    expect(mocks.userFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.userFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          id: { gt: "usr_admin_100" },
        }),
        orderBy: { id: "asc" },
        take: 100,
      }),
    );
    expect(mocks.inboxUpsert).toHaveBeenCalledTimes(102);
    expect(mocks.inboxUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "admin-inbox:admin-alert:PARCEL_ORDER_PAID:KT-2026-1002:usr_super_102" },
      }),
    );
  });

  it("projects non-zero unread count for ADMIN shell bell after dispatchAdminAlertsForEvent", async () => {
    mocks.intentUpsert.mockResolvedValueOnce({
      id: "intent_2",
      operationId: "admin-alert:PARCEL_ORDER_UNPAID_EXPIRED:KT-2026-EXP",
      safePayload: { kind: "DOMAIN_EVENT", dispatchedAt: null },
    });
    mocks.userFindMany.mockResolvedValueOnce([{ id: "usr_super_1", role: UserRole.SUPER_ADMIN }]);
    mocks.inboxUpsert.mockResolvedValueOnce({});
    mocks.settingFindUnique.mockResolvedValueOnce(null);
    mocks.intentUpdate.mockResolvedValueOnce({});

    await dispatchAdminAlertsForEvent(
      {
        eventType: "PARCEL_ORDER_UNPAID_EXPIRED",
        aggregateReference: "KT-2026-EXP",
        title: "Unpaid order expired",
        summary: "Order KT-2026-EXP expired after 24h deadline.",
      },
      { providerOverride: null },
    );

    mocks.inboxCount.mockResolvedValueOnce(1);
    const projection = await getProtectedNotificationProjection("usr_super_1", "/admin/notifications");
    expect(projection).toEqual({ unreadCount: 1, href: "/admin/notifications" });
  });

  it("mounts the live Admin Alert Inbox on /admin/notifications and provides /admin/notifications/inbox", () => {
    const notificationsPage = readRepoFile("app/(admin)/admin/notifications/page.tsx");
    const adminOverview = readRepoFile("components/protected-v2/notification-admin/NotificationAdministrationPage.tsx");
    const combined = `${notificationsPage}\n${adminOverview}`;
    expect(combined).toContain("NotificationCentre");
    expect(existsSync(path.resolve(process.cwd(), "app/(admin)/admin/notifications/inbox/page.tsx"))).toBe(true);
  });
});
