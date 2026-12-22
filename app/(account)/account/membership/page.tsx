import { CustomerPage } from "@/components/protected-v2/customer/CustomerPresentation";
import type { Metadata } from "next";
import Link from "next/link";
import { requireAuth } from "@/lib/auth/guards";
import { prisma } from "@/lib/db/prisma";
import { canStartSubscriptionCheckout } from "@/lib/subscriptions/production-lock";
import { SubscriptionCancelButton } from "@/components/public-v2/membership/SubscriptionCancelButton";
import { SubscriptionCardReplacement } from "@/components/public-v2/membership/SubscriptionCardReplacement";
import { SubscriptionPlanChange } from "@/components/public-v2/membership/SubscriptionPlanChange";
import { SubscriptionRenewalControl } from "@/components/public-v2/membership/SubscriptionRenewalControl";
export const metadata: Metadata = { title: "Membership" };
export default async function AccountMembershipPage() {
  const user = await requireAuth();
  const [contracts, canStart] = await Promise.all([prisma.subscriptionContract.findMany({ where: { customerUserId: user.id, subjectType: "CUSTOMER" }, select: { publicReference: true, version: true, billingCycles: { where: { status: "SCHEDULED", billingDate: { gt: new Date() } }, select: { amountDue: true }, orderBy: { billingDate: "asc" }, take: 1 }, paidThroughAt: true, paymentAuthority: { select: { mode: true, status: true } }, status: true, contractedPrice: true, currentPeriodEnd: true, cancellationEffectiveAt: true, planVersion: { select: { displayName: true } } }, orderBy: { createdAt: "desc" }, take: 50 }), canStartSubscriptionCheckout()]);
  return <CustomerPage title="Membership"><nav className="flex flex-wrap gap-4"><Link className="underline" href="/account/membership/invoices">Invoices</Link><Link className="underline" href="/account/membership/benefits">Benefits</Link>{canStart && <Link className="underline" href="/membership/checkout">Review plans</Link>}</nav>{!contracts.length && <p>No membership is recorded.</p>}{contracts.map(c => <article key={c.publicReference} className="border rounded p-4"><h2 className="font-semibold">{c.planVersion.displayName}</h2><p>{c.status.replaceAll("_"," ")} · R{c.contractedPrice.toFixed(2)} / month</p>{c.currentPeriodEnd && <p>Period ends {c.currentPeriodEnd.toISOString().slice(0,10)}</p>}{c.cancellationEffectiveAt && <p>Cancellation effective {c.cancellationEffectiveAt.toISOString().slice(0,10)}</p>}{(c.status === "ACTIVE" || c.status === "PAUSED") && c.paymentAuthority?.mode === "PLATFORM_SCHEDULED_TOKEN" && c.paidThroughAt && <SubscriptionRenewalControl key={c.version} reference={c.publicReference} version={c.version} status={c.status} paidThrough={c.paidThroughAt.toISOString()} price={(c.billingCycles[0]?.amountDue ?? c.contractedPrice).toFixed(2)} canResume={canStart && c.paidThroughAt > new Date()} />}{canStart && c.status === "ACTIVE" && c.paymentAuthority?.mode === "PLATFORM_SCHEDULED_TOKEN" && <><SubscriptionPlanChange reference={c.publicReference} /><SubscriptionCardReplacement reference={c.publicReference}/></>}{["ACTIVE","PAUSED","GRACE","PAST_DUE","SUSPENDED"].includes(c.status) && <SubscriptionCancelButton reference={c.publicReference}/>}</article>)}</CustomerPage>;
}
