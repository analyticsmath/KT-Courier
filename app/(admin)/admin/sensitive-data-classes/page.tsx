import { SensitiveDataClassesManager } from "@/components/admin/SensitiveDataClassesManager";
import { ProtectedPageFrame, ProtectedPageHeader } from "@/components/protected-v2";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { listSensitiveDataClasses, SENSITIVE_DATA_CODES } from "@/lib/privacy/sensitive-data.service";
import { RETENTION_DATA_CLASSES } from "@/lib/retention/privacy-retention.service";

export default async function SensitiveDataClassesPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.SENSITIVE_DATA_POLICY_READ);
  const [result, canManage] = await Promise.all([
    listSensitiveDataClasses().then(rows => ({ rows, failed: false })).catch(() => ({ rows: [], failed: true })),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.SENSITIVE_DATA_POLICY_MANAGE }),
  ]);
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Governance" title="Sensitive-data classes" description="Maintain restricted data categories, permitted purposes, storage requirements and source-resource mappings." />
    <SensitiveDataClassesManager initialRows={result.rows} initialLoadFailed={result.failed} canManage={canManage} codes={SENSITIVE_DATA_CODES} retentionClasses={RETENTION_DATA_CLASSES} />
  </ProtectedPageFrame>;
}
