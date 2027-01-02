import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission, type HasPermissionArgs } from "@/lib/auth/permissions";

// Called after the draft-management permission check. The transaction
// rechecks the active role and rejects protected plan types independently.
export async function canSignCommissionDraft(user: { id: string; role: HasPermissionArgs["role"] }) {
  if (user.role !== "SUPER_ADMIN") return false;
  const decisions = await Promise.all([
    PERMISSIONS.COMMISSION_PLANS_REVIEW, PERMISSIONS.COMMISSION_PLANS_APPROVE,
  ].map(permissionKey => hasPermission({ userId: user.id, role: user.role, permissionKey })));
  return decisions.every(Boolean);
}
