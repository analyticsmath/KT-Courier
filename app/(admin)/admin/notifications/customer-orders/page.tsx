import { isCurrentNotificationRouteVersion } from "@/lib/notifications/route-repair-policy";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getEffectivePermissionKeysForUser } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { readNotificationReviews } from "@/lib/notifications/review-snapshots";
import { customerOrderReviewPermissions, type CustomerOrderReviewAction } from "@/lib/notifications/customer-order-review";
import { NOTIFICATION_PRODUCTION_VALIDATION_APPROVED } from "@/lib/notifications/production-readiness";
import { CustomerOrderNotificationReview, type CustomerOrderReviewRow } from "@/components/protected-v2/notification-admin/CustomerOrderNotificationReview";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";

export default async function CustomerOrderNotificationsPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.NOTIFICATION_TEMPLATE_READ);
  await requireAdminPagePermission(PERMISSIONS.NOTIFICATION_ROUTE_READ);
  const permissions = await getEffectivePermissionKeysForUser({ userId: user.id, role: user.role });
  const reviews = await readNotificationReviews(prisma);
  const rows: CustomerOrderReviewRow[] = reviews.map(({ definition, policy, version, routeVersion, revision }) => {
    const currentRoute = isCurrentNotificationRouteVersion(routeVersion, version, policy);
    const actions: CustomerOrderReviewRow["actions"] = [];
    const add = (action: CustomerOrderReviewAction, label: string, eligible: boolean) => { if (eligible && permissions.includes(customerOrderReviewPermissions[action])) actions.push({ action, label }); };
    add("APPROVE_TEMPLATE", "Approve template", version?.status === "UNDER_REVIEW");
    add("PUBLISH_TEMPLATE", "Publish template", version?.status === "APPROVED" && (user.role === "SUPER_ADMIN" || version.approvedByUserId !== user.id));
    add("APPROVE_RECIPIENT_POLICY", "Approve recipient policy", policy?.status === "DRAFT");
    add("PREPARE_ROUTE", routeVersion ? "Prepare replacement route" : "Prepare delivery route", !currentRoute && version?.status === "PUBLISHED" && !!version.approvedAt && policy?.status === "APPROVED" && !!policy.approvedAt);
    add("APPROVE_ROUTE", "Approve delivery route", currentRoute && routeVersion?.status === "DRAFT");
    add("ACTIVATE_ROUTE", "Activate future order updates", currentRoute && routeVersion?.status === "APPROVED" && (user.role === "SUPER_ADMIN" || routeVersion.approvedByUserId !== user.id));
    return { revision, eventType: definition.eventType, recipientPolicyKey: definition.recipientPolicyKey, label: definition.eventType.replaceAll("_", " ").toLowerCase(), recipientSummary: definition.recipientSummary, title: version?.subjectTemplate ?? "", body: version?.plainTextTemplate ?? "", templateStatus: version?.status ?? "NOT_PREPARED", recipientPolicyStatus: policy?.status ?? "NOT_PREPARED", routeStatus: routeVersion ? (currentRoute ? routeVersion.status : "STALE — REPLACEMENT REQUIRED") : "NOT_PREPARED", activatedAt: currentRoute && routeVersion?.status === "ACTIVE" ? routeVersion.activatedAt?.toISOString() ?? null : null, actions, publisherMustDiffer: version?.status === "APPROVED" && user.role !== "SUPER_ADMIN" && version.approvedByUserId === user.id, activatorMustDiffer: routeVersion?.status === "APPROVED" && user.role !== "SUPER_ADMIN" && routeVersion.approvedByUserId === user.id };
  });
  rows.sort((a, b) => Number(a.routeStatus === "ACTIVE") - Number(b.routeStatus === "ACTIVE"));
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Notification administration" title="Order, payment and refund updates" description="Review the prepared copy and recipient policy, publish the template, then prepare, approve and activate the delivery route. Super Admins can approve and publish. Other approvers need a second administrator to publish." />
    <p className="mb-6">Activation applies to new source events. Historical events receive no backfill. Guest email requires contact verification; guests have no account inbox. Email preferences, suppression and quiet hours apply.</p>
    <CustomerOrderNotificationReview rows={rows} locked={!NOTIFICATION_PRODUCTION_VALIDATION_APPROVED}
      canPrepareDrafts={[PERMISSIONS.NOTIFICATION_TEMPLATE_MANAGE, PERMISSIONS.NOTIFICATION_CATEGORY_MANAGE, PERMISSIONS.NOTIFICATION_ROUTE_MANAGE].every(permission => permissions.includes(permission))} />
  </ProtectedPageFrame>;
}
