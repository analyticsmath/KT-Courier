import { ProtectedPageFrame, ProtectedPageHeader } from "@/components/protected-v2";
import { LegalHoldsManager } from "@/components/admin/LegalHoldsManager";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { listGovernedRetentionHolds } from "@/lib/retention/governed-hold.service";

export default async function LegalHoldsPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.LEGAL_HOLDS_READ);
  const [result, canManage] = await Promise.all([
    listGovernedRetentionHolds().then(items => ({ items, failed: false })).catch(() => ({ items: [], failed: true })),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.LEGAL_HOLDS_MANAGE }),
  ]);
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Governance" title="Legal holds" description="Preserve records for disputes, incidents and lawful retention obligations. Releasing a hold does not delete the record." />
    <LegalHoldsManager evaluatedAt={new Date().toISOString()} canManage={canManage} initialLoadFailed={result.failed} initialHolds={result.items.map(row => ({ id: row.id, subjectType: row.subjectType, subjectReference: row.subjectReference, reasonCode: row.reasonCode, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), releasedAt: row.releasedAt?.toISOString() ?? null, expiresAt: row.expiresAt?.toISOString() ?? null }))} />
  </ProtectedPageFrame>;
}
