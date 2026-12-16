import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { notificationAdminAccess, notificationFailure } from "@/lib/notifications/admin-api";
import { prepareCustomerOrderNotifications } from "@/lib/notifications/customer-order-configuration";
import { prepareRequiredDomainNotifications } from "@/lib/notifications/required-domain-configuration";

/** Reconcile source-defined drafts without approving, publishing, activating,
 * or sending any messages. Keep the same transaction lock as review actions. */
export async function POST(request: Request): Promise<Response> {
  const access = await notificationAdminAccess(request, PERMISSIONS.NOTIFICATION_TEMPLATE_MANAGE, true);
  if ("response" in access) return access.response ?? NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  for (const permissionKey of [PERMISSIONS.NOTIFICATION_CATEGORY_MANAGE, PERMISSIONS.NOTIFICATION_ROUTE_MANAGE]) {
    if (!await hasPermission({ userId: access.user.id, role: access.user.role, permissionKey })) {
      return NextResponse.json({ error: "Missing required permission." }, { status: 403 });
    }
  }
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('client-customer-notification-preparation')::bigint)`);
      await prepareCustomerOrderNotifications(tx);
      await prepareRequiredDomainNotifications(tx);
      await tx.adminActivityLog.create({ data: {
        actorUserId: access.user.id, action: "UPDATE", entityType: "NotificationGovernance",
        entityId: "required-domain-definitions", message: "Prepared current source-defined notification review drafts.",
        metadata: { action: "PREPARE_REQUIRED_NOTIFICATION_DRAFTS", commercialActivation: false },
      } });
    }, { timeout: 30000 });
    return NextResponse.json({ data: { status: "DRAFTS_PREPARED" } });
  } catch (error) { return notificationFailure(error); }
}
