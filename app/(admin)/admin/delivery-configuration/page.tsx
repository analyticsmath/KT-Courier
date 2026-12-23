import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { prisma } from "@/lib/db/prisma";
import { DeliveryConfiguration } from "@/components/forms/DeliveryConfiguration";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2";
export default async function Page() {
  await requireAdminPagePermission(PERMISSIONS.COMMERCIAL_CONFIGURATION_MANAGE);
  const modules = await prisma.businessModule.findMany({where:{archivedAt:null,kind:{in:["COURIER","HYBRID"]}}, select:{id:true,displayName:true}, orderBy:{displayName:"asc"}});
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader title="Delivery services & tariffs" />
      <OperationalPanel title="Versioned delivery configuration">
        <DeliveryConfiguration modules={modules} />
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
