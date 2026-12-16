import { CustomerPage } from "@/components/protected-v2/customer/CustomerPresentation";
import type { Metadata } from "next";
import Link from "next/link";
import { requireAuth } from "@/lib/auth/guards";
import { prisma } from "@/lib/db/prisma";
export const metadata: Metadata = { title: "Membership benefits" };
export default async function MembershipBenefitsPage() {
  const user = await requireAuth();
  const benefits = await prisma.subscriptionEntitlementGrant.findMany({ where: { customerUserId: user.id, subjectType: "CUSTOMER", contract: { customerUserId: user.id } }, select: { publicReference: true, status: true, remainingAmount: true, remainingQuantity: true, effectiveUntil: true, benefitDefinition: { select: { benefitType: true } } }, orderBy: { effectiveUntil: "desc" }, take: 200 });
  return <CustomerPage title="Membership benefits"><Link href="/account/membership" className="underline">Back to membership</Link>{!benefits.length && <p>No benefits are recorded.</p>}{benefits.map(b => <article key={b.publicReference} className="border rounded p-4"><h2 className="font-semibold">{b.benefitDefinition.benefitType.replaceAll("_"," ")}</h2><p>{b.status} · Remaining {b.remainingQuantity ?? b.remainingAmount?.toFixed(2) ?? "—"}</p><p>Valid until {b.effectiveUntil.toISOString().slice(0,10)}</p></article>)}</CustomerPage>;
}
