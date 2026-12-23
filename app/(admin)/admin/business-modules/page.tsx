import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { prisma } from "@/lib/db/prisma";
import { ModuleCommercialPolicySchema } from "@/lib/commercial/module-price-policy";
import { BusinessModuleManager } from "@/components/admin/BusinessModuleManager";
import { ProtectedPageFrame, ProtectedPageHeader, OperationalPanel } from "@/components/protected-v2";
export default async function Page(){
  await requireAdminPagePermission(PERMISSIONS.COMMERCIAL_CONFIGURATION_MANAGE);
  const [modules,categories,surcharges,services,regions]=await Promise.all([
    prisma.businessModule.findMany({where:{archivedAt:null},orderBy:{code:"asc"}}),
    prisma.catalogCategory.findMany({select:{id:true,path:true,businessModuleId:true,version:true},orderBy:{path:"asc"}}),
    prisma.commercialSurcharge.findMany({orderBy:[{stableKey:"asc"},{versionNumber:"desc"}],distinct:["stableKey"]}),
    prisma.deliveryServiceDefinition.findMany({where:{status:"ACTIVE",stableKey:{startsWith:"CLIENT_"}},distinct:["stableKey"],select:{stableKey:true,displayName:true},orderBy:{versionNumber:"desc"}}),
    prisma.deliveryRegion.findMany({where:{active:true},select:{id:true,name:true},orderBy:{name:"asc"}}),
  ]);
  return <ProtectedPageFrame><ProtectedPageHeader title="Business modules" description="Govern commercial scope and category mappings."/><OperationalPanel title="Module configuration"><BusinessModuleManager modules={modules.map(m=>({id:m.id,code:m.code,displayName:m.displayName,kind:m.kind,enabled:m.enabled,publicEnabled:m.publicEnabled,storeOnboardingEnabled:m.storeOnboardingEnabled,updatedAt:m.updatedAt.toISOString(),commercialPolicy:ModuleCommercialPolicySchema.safeParse(m.commercialPolicy).data??null,hasInvalidPricing:m.commercialPolicy!=null&&!ModuleCommercialPolicySchema.safeParse(m.commercialPolicy).success}))} categories={categories} surcharges={surcharges.flatMap(s=>Array.isArray(s.moduleScope)&&s.moduleScope.length===1&&typeof s.moduleScope[0]==="string"?[{stableKey:s.stableKey,versionNumber:s.versionNumber,enabled:s.enabled,calculationType:s.calculationType,value:s.value.toString(),moduleId:s.moduleScope[0],serviceKey:Array.isArray(s.serviceScope)&&typeof s.serviceScope[0]==="string"?s.serviceScope[0]:null,regionId:Array.isArray(s.regionScope)&&typeof s.regionScope[0]==="string"?s.regionScope[0]:null,customerMessage:s.customerMessage??""}]:[])} services={services} regions={regions}/></OperationalPanel></ProtectedPageFrame>;
}
