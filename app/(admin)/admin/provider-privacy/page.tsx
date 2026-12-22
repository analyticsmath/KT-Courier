import { ProviderPrivacyManager } from "@/components/admin/ProviderPrivacyManager";
import { ProtectedPageFrame, ProtectedPageHeader } from "@/components/protected-v2";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { listProviderGovernance } from "@/lib/privacy/provider-governance.service";
import { prisma } from "@/lib/db/prisma";

export default async function ProviderPrivacyPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.PROVIDER_PRIVACY_READ);
  const [result, canManage, canReview, canManageClasses] = await Promise.all([
    Promise.all([
      listProviderGovernance(),
      prisma.sensitiveDataClass.findMany({ where: { status: "ACTIVE" }, orderBy: { code: "asc" }, select: { id: true, code: true } }),
    ]).then(([records, classes]) => ({ records, classes, failed: false })).catch(() => ({ records: [], classes: [], failed: true })),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.PROVIDER_PRIVACY_MANAGE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.PROVIDER_PRIVACY_REVIEW }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.SENSITIVE_DATA_POLICY_READ }),
  ]);
  const records = result.records.map(record => ({ ...record, updatedAt: record.updatedAt.toISOString(), reviewedAt: record.reviewedAt?.toISOString() ?? null }));
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Governance" title="Provider privacy reviews" description="Record processor obligations, data classes, processing regions and independent review evidence." />
    <ProviderPrivacyManager initialRecords={records} classes={result.classes} canManage={canManage} canReview={canReview} canManageClasses={canManageClasses} actorUserId={user.id} initialLoadFailed={result.failed} />
  </ProtectedPageFrame>;
}
