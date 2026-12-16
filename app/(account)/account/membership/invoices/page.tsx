import { CustomerPage } from "@/components/protected-v2/customer/CustomerPresentation";
import type { Metadata } from "next";
import Link from "next/link";
import { requireAuth } from "@/lib/auth/guards";
import { prisma } from "@/lib/db/prisma";
export const metadata: Metadata = { title: "Membership invoices" };
export default async function MembershipInvoicesPage() {
  const user = await requireAuth();
  const invoices = await prisma.subscriptionInvoice.findMany({ where: { contract: { customerUserId: user.id, subjectType: "CUSTOMER" } }, select: { invoiceNumber: true, status: true, total: true, issuedAt: true, dueAt: true }, orderBy: { issuedAt: "desc" }, take: 200 });
  return <CustomerPage title="Membership invoices"><Link href="/account/membership" className="underline">Back to membership</Link>{!invoices.length && <p>No invoices are recorded.</p>}{invoices.map(i => <article key={i.invoiceNumber} className="border rounded p-4"><h2 className="font-semibold">{i.invoiceNumber}</h2><p>R{i.total.toFixed(2)} · {i.status}</p><p>Issued {i.issuedAt.toISOString().slice(0,10)} · Due {i.dueAt.toISOString().slice(0,10)}</p></article>)}</CustomerPage>;
}
