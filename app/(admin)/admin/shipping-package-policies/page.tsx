import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { parcelClassifications } from "@/lib/commercial/parcel-handling-contract";
import { prisma } from "@/lib/db/prisma";
import { PackagePolicyManager } from "@/components/admin/PackagePolicyManager";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";

export default async function PackagePoliciesPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.SHIPPING_PACKAGE_POLICIES_READ);
  const [rows, canManage] = await Promise.all([
    prisma.shippingPackagePolicyVersion.findMany({
      orderBy: [{ stableKey: "asc" }, { versionNumber: "desc" }],
      take: 200,
    }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.SHIPPING_PACKAGE_POLICIES_MANAGE }),
  ]);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader eyebrow="Operations" title="Package and handling policies" description="Manage the effective-dated packaging, restricted-content, declared-value and insurance rules. Save a draft first; activate only an approved policy." />
      <OperationalPanel title="Policy versions">
        <PackagePolicyManager
          canManage={canManage}
          rows={rows.map(r => ({
            id: r.id, stableKey: r.stableKey, versionNumber: r.versionNumber,
            status: r.status, effectiveFrom: r.effectiveFrom.toISOString(), effectiveTo: r.effectiveTo?.toISOString() ?? null,
            allowedClassifications: parcelClassifications(r.packagingRequirements),
            prohibitedClassifications: Array.isArray(r.prohibitedClassifications) ? r.prohibitedClassifications.filter((x): x is string => typeof x === "string") : [],
            fragileHandlingRequired: r.fragileHandlingRequired, highValueDeclarationRequired: r.highValueDeclarationRequired,
            declaredValueMinimum: r.declaredValueMinimum?.toString() ?? null, declaredValueMaximum: r.declaredValueMaximum?.toString() ?? null,
            insuranceMode: r.insuranceMode, insuranceCoverageLimit: r.insuranceCoverageLimit?.toString() ?? null,
            packagingRequirements: r.packagingRequirements && typeof r.packagingRequirements === "object" && !Array.isArray(r.packagingRequirements) && "instructions" in r.packagingRequirements && typeof r.packagingRequirements.instructions === "string" ? r.packagingRequirements.instructions : null,
          }))}
        />
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
