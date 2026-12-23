import Link from "next/link";
import { requireAuth } from "@/lib/auth/guards";
import { prisma } from "@/lib/db/prisma";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
export const metadata = { title: "Choose a business workspace", robots: { index: false, follow: false } };
export default async function BusinessWorkspacesPage() {
  const user = await requireAuth("/business-workspaces");
  const allowed = user.status === "ACTIVE" && ["CUSTOMER", "STORE"].includes(user.role);
  const [owned, memberships] = allowed ? await Promise.all([
    prisma.store.findMany({ where: { ownerUserId: user.id, status: { notIn: ["SUSPENDED", "DISABLED"] } }, select: { id: true, name: true, status: true }, orderBy: { name: "asc" } }),
    prisma.storeEmployeeMembership.findMany({ where: { userId: user.id, status: "ACTIVE", store: { status: "ACTIVE" } }, select: { store: { select: { id: true, name: true, status: true } } }, orderBy: { store: { name: "asc" } } }),
  ]) : [[], []];
  const ownedIds = new Set(owned.map(store => store.id));
  const workspaces = [
    ...owned.map(store => ({ ...store, relationship: "Owner" })),
    ...memberships.filter(m => !ownedIds.has(m.store.id)).map(m => ({ ...m.store, relationship: "Employee" })),
  ];
  return <ProtectedPageFrame>
    <ProtectedPageHeader title="Choose a business workspace" description="Your personal account remains signed in. Select the business to use in this tab. Access is verified again when you open it."/>
    <OperationalPanel title="Your available businesses">
      {workspaces.length ? <ul className="grid gap-3 sm:grid-cols-2">{workspaces.map(store => <li key={store.id}><Link href={scopeStoreHref("/store/workspace", store.id)} className="block rounded-lg border p-4"><strong>{store.name}</strong><p className="text-sm">{store.relationship} · {store.status.toLowerCase()}</p></Link></li>)}</ul> : <p>No accessible businesses. If access was removed or the business is disabled, contact the business owner or support before continuing.</p>}
      <nav className="mt-5 flex gap-5">{user.role === "CUSTOMER" ? <Link className="underline" href="/account">Personal account</Link> : user.role === "STORE" ? <Link className="underline" href="/store-status">Store status</Link> : null}<Link className="underline" href="/">Home</Link></nav>
    </OperationalPanel>
  </ProtectedPageFrame>;
}
