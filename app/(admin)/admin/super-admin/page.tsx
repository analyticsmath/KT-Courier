import { requireRole } from "@/lib/auth/guards";
import { UserRole } from "@/types/db";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { SuperAdminCommerceDesk } from "@/components/admin/SuperAdminCommerceDesk";

export const dynamic = "force-dynamic";
export default async function SuperAdminPage() {
  await requireRole(UserRole.SUPER_ADMIN);
  return <ProtectedPageFrame>
    <ProtectedPageHeader title="Super Admin commerce" description="Onboard stores, create catalog and price drafts, review operations and initiate secure account recovery." />
    <SuperAdminCommerceDesk />
  </ProtectedPageFrame>;
}
