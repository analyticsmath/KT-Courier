import Link from "next/link";
import { prisma } from "@/lib/db/prisma";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { ProtectedPageFrame, ProtectedPageHeader, OperationalPanel } from "@/components/protected-v2";
import { SubscriptionRecoveryAction } from "@/components/protected-v2/admin/subscriptions/SubscriptionAdminControls";
export default async function Page(){
  const user=await requireAdminPagePermission(PERMISSIONS.SUBSCRIPTION_CONTRACTS_READ);
  const [contracts,canRecover]=await Promise.all([prisma.subscriptionContract.findMany({select:{publicReference:true,status:true,subjectType:true,contractedPrice:true,currentPeriodEnd:true,cancellationEffectiveAt:true,planVersion:{select:{displayName:true}}},orderBy:{createdAt:"desc"},take:100}),hasPermission({userId:user.id,role:user.role,permissionKey:PERMISSIONS.SUBSCRIPTION_CONTRACTS_RECONCILE})]);
  return <ProtectedPageFrame><ProtectedPageHeader title="Subscription contracts" description="Inspect current contracts, verified billing periods and canonical recovery actions." actions={<Link href="/admin/subscriptions/reconciliation">Reconciliation cases</Link>}/><OperationalPanel title="Latest 100 contracts">{contracts.length?contracts.map(c=><article className="border-b py-4 space-y-2" key={c.publicReference}><h2 className="font-semibold">{c.planVersion.displayName}</h2><p>{c.publicReference} · {c.subjectType} · {c.status} · R{c.contractedPrice.toFixed(2)}</p><p>Period ends: {c.currentPeriodEnd?.toISOString().slice(0,10)??"Not yet paid"}</p>{c.cancellationEffectiveAt&&<p>Cancellation: {c.cancellationEffectiveAt.toISOString().slice(0,10)}</p>}{canRecover&&<SubscriptionRecoveryAction reference={c.publicReference}/>}</article>):<p>No contracts recorded.</p>}</OperationalPanel></ProtectedPageFrame>;
}
