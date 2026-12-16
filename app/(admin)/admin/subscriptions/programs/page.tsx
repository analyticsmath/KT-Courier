import Link from "next/link";
import { prisma } from "@/lib/db/prisma";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { ProtectedPageFrame, ProtectedPageHeader, OperationalPanel } from "@/components/protected-v2";
import { ProgrammeDraftForm } from "@/components/protected-v2/admin/subscriptions/SubscriptionAdminControls";
export default async function Page(){
  const user=await requireAdminPagePermission(PERMISSIONS.SUBSCRIPTION_PROGRAMS_READ);
  const [programmes,canCreate]=await Promise.all([prisma.subscriptionProgram.findMany({include:{_count:{select:{planVersions:true,contracts:true}}},orderBy:{createdAt:"desc"},take:200}),hasPermission({userId:user.id,role:user.role,permissionKey:PERMISSIONS.SUBSCRIPTION_PROGRAMS_MANAGE})]);
  return <ProtectedPageFrame><ProtectedPageHeader title="Subscription programmes" description="Create programme drafts; publishing an independently approved plan activates its programme." actions={<Link href="/admin/subscriptions/plans">Plan versions</Link>}/>{canCreate&&<OperationalPanel title="New programme"><ProgrammeDraftForm/></OperationalPanel>}<OperationalPanel title="Programmes">{programmes.length?programmes.map(p=><article key={p.id} className="border-b py-4"><h2 className="font-semibold">{p.name}</h2><p>{p.code} · {p.subjectType} · {p.status}</p><p>{p._count.planVersions} plan versions · {p._count.contracts} contracts</p></article>):<p>No programmes recorded.</p>}</OperationalPanel></ProtectedPageFrame>;
}
