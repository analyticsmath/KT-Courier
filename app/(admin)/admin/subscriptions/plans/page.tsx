import Link from "next/link";
import { prisma } from "@/lib/db/prisma";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { resolveSubscriptionsGovernedReady } from "@/lib/subscriptions/production-lock";
import { ProtectedPageFrame, ProtectedPageHeader, OperationalPanel } from "@/components/protected-v2";
import { SubscriptionPlanDraftForm, SubscriptionPlanAction } from "@/components/protected-v2/admin/subscriptions/SubscriptionAdminControls";
export default async function Page(){
  const user=await requireAdminPagePermission(PERMISSIONS.SUBSCRIPTION_PLANS_READ);
  const permit=(permissionKey:string)=>hasPermission({userId:user.id,role:user.role,permissionKey});
  const [plans,programmes,ready,create,review,approve,activate,retire]=await Promise.all([
    prisma.subscriptionPlanVersion.findMany({include:{program:{select:{name:true}},benefits:true},orderBy:{createdAt:"desc"},take:100}),
    prisma.subscriptionProgram.findMany({where:{status:{not:"RETIRED"}},select:{id:true,name:true,subjectType:true},orderBy:{name:"asc"},take:200}),
    resolveSubscriptionsGovernedReady(),permit(PERMISSIONS.SUBSCRIPTION_PLANS_CREATE),permit(PERMISSIONS.SUBSCRIPTION_PLANS_REVIEW),permit(PERMISSIONS.SUBSCRIPTION_PLANS_APPROVE),permit(PERMISSIONS.SUBSCRIPTION_PLANS_ACTIVATE),permit(PERMISSIONS.SUBSCRIPTION_PLANS_RETIRE)]);
  return <ProtectedPageFrame><ProtectedPageHeader title="Subscription plan versions" description="Create priced membership drafts, independently review them, and activate approved versions." actions={<Link href="/admin/subscriptions/programs">Programmes</Link>}/>
    {!ready&&<OperationalPanel title="Module approval"><p>Drafts and independent plan review are available. New plan activation also requires subscription module approval.</p><Link href="/admin/production-readiness" className="underline">Production readiness</Link></OperationalPanel>}
    {create&&<OperationalPanel title="Create plan version"><SubscriptionPlanDraftForm programmes={programmes}/></OperationalPanel>}
    <OperationalPanel title="Plan versions">{plans.length?plans.map(p=><article key={p.id} className="border-b py-4 space-y-2"><h2 className="font-semibold">{p.displayName} · {p.program.name} · v{p.versionNumber}</h2><p>{p.status} · R{p.priceAmount.toFixed(2)} per month</p><p>{p.fullDescription}</p><ul>{p.benefits.map(b=><li key={b.id}>{b.benefitType.replaceAll("_"," ")} {b.quantity??b.amount?.toFixed(2)??""}</li>)}</ul>{p.status==="DRAFT"&&review&&<SubscriptionPlanAction reference={p.publicReference} action="submit"/>}{p.status==="UNDER_REVIEW"&&approve&&<><SubscriptionPlanAction reference={p.publicReference} action="approve"/><SubscriptionPlanAction reference={p.publicReference} action="reject"/></>}{p.status==="APPROVED"&&activate&&ready&&<SubscriptionPlanAction reference={p.publicReference} action="activate"/>}{p.status==="ACTIVE"&&retire&&<SubscriptionPlanAction reference={p.publicReference} action="retire"/>}</article>):<p>No plan versions recorded.</p>}</OperationalPanel>
  </ProtectedPageFrame>;
}
