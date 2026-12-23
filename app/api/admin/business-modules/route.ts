import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { ModuleCommercialPolicySchema } from "@/lib/commercial/module-price-policy";
import { bumpGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("SAVE"), id: z.string().cuid().optional(), expectedUpdatedAt: z.iso.datetime().optional(), code: z.string().regex(/^[A-Z][A-Z0-9_]{2,40}$/), displayName: z.string().trim().min(2).max(100), kind: z.enum(["COURIER","MARKETPLACE","HYBRID"]), enabled: z.boolean(), publicEnabled: z.boolean(), storeOnboardingEnabled: z.boolean(), commercialPolicy: ModuleCommercialPolicySchema.nullable().optional(), reason: z.string().trim().min(10).max(300) }).strict(),
  z.object({ action: z.literal("SAVE_SURCHARGE"), stableKey: z.string().regex(/^[A-Z][A-Z0-9_]{2,60}$/), expectedVersion: z.number().int().nonnegative(), moduleId: z.string().cuid(), serviceKey: z.string().regex(/^(CLIENT_[A-Z0-9_]{2,40}|MARKETPLACE_MATRIX)$/).nullable(), regionId: z.string().cuid().nullable(), calculationType:z.enum(["FIXED","PERCENTAGE"]), value:z.string().regex(/^\d{1,8}(\.\d{1,4})?$/), enabled:z.boolean(), customerMessage:z.string().trim().min(3).max(160), reason:z.string().trim().min(10).max(300) }).strict(),
  z.object({ action: z.literal("MAP_CATEGORY"), categoryId: z.string().cuid(), expectedVersion: z.number().int().positive(), moduleId: z.string().cuid().nullable(), reason: z.string().trim().min(10).max(300) }).strict(),
]);
export async function POST(request: NextRequest) {
  const origin = await enforceSameOriginRequest(request); if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.COMMERCIAL_CONFIGURATION_MANAGE, {request}); if(auth.response) return auth.response;
  const input = schema.safeParse(await request.json().catch(()=>null)); if(!input.success) return NextResponse.json({ error: "Check module code, configuration and reason." }, { status:422 });
  const data = input.data;
  if (data.action === "SAVE" && data.kind === "COURIER" && data.commercialPolicy?.sellerCommissionBps !== undefined) {
    return NextResponse.json({ error: "Seller commission applies only to marketplace or hybrid modules." }, { status: 422 });
  }
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"business-module-governance"}))`;
      if(data.action === "SAVE_SURCHARGE"){
        if (!await tx.businessModule.findFirst({where:{id:data.moduleId,archivedAt:null},select:{id:true}})) throw new Error("INVALID_MODULE");
        if (data.serviceKey && data.serviceKey !== "MARKETPLACE_MATRIX" && !await tx.deliveryServiceDefinition.findFirst({where:{stableKey:data.serviceKey,status:"ACTIVE"},select:{id:true}})) throw new Error("INVALID_SERVICE");
        if(data.regionId && !await tx.deliveryRegion.findFirst({where:{id:data.regionId,active:true},select:{id:true}})) throw new Error("INVALID_REGION");
        const value = new Prisma.Decimal(data.value);
        if(value.lt(0) || (data.calculationType==="PERCENTAGE" && value.gt(1)) || (data.calculationType==="FIXED" && value.gt(1000000)) || (data.enabled && value.lte(0))) throw new Error("INVALID_VALUE");
        const prior=await tx.commercialSurcharge.findFirst({where:{stableKey:data.stableKey},orderBy:{versionNumber:"desc"}});
        if((prior?.versionNumber??0)!==data.expectedVersion) throw new Error("VERSION_CONFLICT");
        if(prior && (!Array.isArray(prior.moduleScope) || prior.moduleScope.length!==1 || prior.moduleScope[0]!==data.moduleId)) throw new Error("IMMUTABLE_SCOPE");
        const now=new Date();
        await tx.commercialSurcharge.updateMany({where:{stableKey:data.stableKey,OR:[{effectiveTo:null},{effectiveTo:{gt:now}}]},data:{effectiveTo:now}});
        const created=await tx.commercialSurcharge.create({data:{stableKey:data.stableKey,versionNumber:(prior?.versionNumber??0)+1,enabled:data.enabled,calculationType:data.calculationType,value,reason:data.reason,customerMessage:data.customerMessage,moduleScope:[data.moduleId],serviceScope:data.serviceKey?[data.serviceKey]:[],regionScope:data.regionId?[data.regionId]:[],effectiveFrom:now,createdByUserId:auth.user.id}});
        await tx.adminActivityLog.create({data:{actorUserId:auth.user.id,action:"CREATE",entityType:"CommercialSurcharge",entityId:created.id,message:data.reason,metadata:{stableKey:created.stableKey,versionNumber:created.versionNumber,moduleId:data.moduleId,enabled:data.enabled}}});
      } else if(data.action === "MAP_CATEGORY"){
        if (data.moduleId && !await tx.businessModule.findFirst({where:{id:data.moduleId,archivedAt:null,kind:{in:["MARKETPLACE","HYBRID"]}},select:{id:true}})) throw new Error("INVALID_MODULE");
        const edited = await tx.catalogCategory.updateMany({where:{id:data.categoryId,version:data.expectedVersion},data:{businessModuleId:data.moduleId,version:{increment:1},updatedByUserId:auth.user.id}});
        if(edited.count!==1) throw new Error("VERSION_CONFLICT");
        await tx.adminActivityLog.create({data:{actorUserId:auth.user.id,action:"UPDATE",entityType:"CatalogCategory",entityId:data.categoryId,message:data.reason,metadata:{businessModuleId:data.moduleId}}});
      } else {
        const values = {displayName:data.displayName,kind:data.kind,enabled:data.enabled,publicEnabled:data.publicEnabled,storeOnboardingEnabled:data.storeOnboardingEnabled,...(data.commercialPolicy!==undefined?{commercialPolicy:data.commercialPolicy===null?Prisma.DbNull:data.commercialPolicy}:{})};
        const prior = data.id ? await tx.businessModule.findUnique({where:{id:data.id}}) : null;
        if(data.id && (!prior || prior.archivedAt || prior.code!==data.code || prior.updatedAt.toISOString()!==data.expectedUpdatedAt)) throw new Error("VERSION_CONFLICT");
        if(prior && prior.kind!==data.kind) throw new Error("IMMUTABLE_KIND");
        const item = prior ? await tx.businessModule.update({where:{id:prior.id},data:values}) : await tx.businessModule.create({data:{code:data.code,...values}});
        await tx.adminActivityLog.create({data:{actorUserId:auth.user.id,action:prior ? "UPDATE":"CREATE",entityType:"BusinessModule",entityId:item.id,message:data.reason,metadata:{code:item.code,previousUpdatedAt:prior?.updatedAt.toISOString()??null,enabled:item.enabled,publicEnabled:item.publicEnabled,storeOnboardingEnabled:item.storeOnboardingEnabled,previousCommercialPolicy:prior?.commercialPolicy??null,commercialPolicy:item.commercialPolicy??null}}});
      }
      await bumpGlobalCommercePolicyRevision(tx,{actorUserId:auth.user.id,reason:data.reason});
    });
    return NextResponse.json({ok:true});
  } catch(error) {
    return NextResponse.json({error:error instanceof Error && error.message==="VERSION_CONFLICT" ? "Configuration changed. Reload before saving." : "Module or category configuration could not be saved. Check the selected code, kind and current version."},{status:409});
  }
}
