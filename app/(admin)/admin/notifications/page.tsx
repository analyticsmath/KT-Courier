import { NotificationAdministrationOverview } from "@/components/protected-v2/notification-admin/NotificationAdministrationPage";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

export const dynamic = "force-dynamic";

export default async function AdminNotificationsPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.NOTIFICATION_AUDIT_READ);
  return <NotificationAdministrationOverview adminUserId={user.id} />;
}
