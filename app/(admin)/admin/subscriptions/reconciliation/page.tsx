import Link from "next/link";
import { prisma } from "@/lib/db/prisma";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
export default async function Page(){
  await requireAdminPagePermission(PERMISSIONS.SUBSCRIPTION_CONTRACTS_RECONCILE);
  const cases=await prisma.subscriptionReconciliationCase.findMany({select:{publicReference:true,reason:true,status:true,priority:true,safeSummary:true,lastObservedAt:true,contract:{select:{publicReference:true}}},orderBy:{lastObservedAt:"desc"},take:100});
  return <ProtectedPageFrame><ProtectedPageHeader title="Subscription reconciliation" description="Durable billing and entitlement cases requiring canonical review." actions={<Link href="/admin/subscriptions/contracts">Contracts and recovery</Link>}/><OperationalPanel title="Latest 100 cases">{cases.length?cases.map(c=><article key={c.publicReference} className="border-b py-4"><h2 className="font-semibold">{c.reason.replaceAll("_"," ")} · {c.priority}</h2><p>{c.status} · {c.publicReference}</p><p>{c.safeSummary}</p><p>Contract: {c.contract?.publicReference??"Not linked"} · Observed {c.lastObservedAt.toISOString()}</p></article>):<p>No reconciliation cases recorded.</p>}</OperationalPanel></ProtectedPageFrame>;
}
