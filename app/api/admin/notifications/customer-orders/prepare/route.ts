import { NextResponse } from "next/server";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { notificationAdminAccess, notificationFailure } from "@/lib/notifications/admin-api";
import { prepareNotificationReviewDrafts } from "@/lib/notifications/prepare-review-drafts";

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
    await prepareNotificationReviewDrafts(access.user.id);
    return NextResponse.json({ data: { status: "DRAFTS_PREPARED" } });
  } catch (error) { return notificationFailure(error); }
}
