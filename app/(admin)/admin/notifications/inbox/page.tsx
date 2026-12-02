import Link from "next/link";
import { NotificationCentre } from "@/components/notifications/NotificationCentre";
import { ProtectedPageFrame, ProtectedPageHeader } from "@/components/protected-v2";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

export const dynamic = "force-dynamic";

export default async function AdminNotificationInboxPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.NOTIFICATION_READ_OWN);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Notification administration"
        title="Admin & SuperAdmin alert inbox"
        description="Operational alerts for parcel lifecycle, payments, unpaid expiries, COD custody, and reconciliation exceptions."
        breadcrumbs={[
          { label: "Notifications", href: "/admin/notifications" },
          { label: "Alert inbox" },
        ]}
        actions={
          <Link className="eo-inline-action" href="/admin/notifications/alerts">
            Configure email recipients &amp; delivery logs
          </Link>
        }
      />
      <NotificationCentre userId={user.id} title="System alert inbox" />
    </ProtectedPageFrame>
  );
}
