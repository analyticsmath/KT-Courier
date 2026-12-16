import type { Metadata } from "next";
import Link from "next/link";
import { prisma } from "@/lib/db/prisma";
import { canStartSubscriptionCheckout } from "@/lib/subscriptions/production-lock";
import { SubscriptionCheckoutForm } from "@/components/public-v2/membership/SubscriptionCheckoutForm";

export const metadata: Metadata = {
  title: "Membership checkout",
  description: "Review available KT Couriers membership plans and billing terms.",
  alternates: { canonical: "/membership/checkout" },
  robots: { index: false, follow: false },
};

export default async function MembershipCheckoutPage({ searchParams }: { searchParams: Promise<{ reference?: string; trxref?: string }> }) {
  const params = await searchParams;
  if (params.reference || params.trxref) return <main className="container-public py-16"><h1 className="text-3xl font-semibold">Payment submitted</h1><p className="mt-4">Your membership is activated only after Paystack confirms payment. Visit your account to see the verified status.</p><Link className="mt-4 inline-block underline" href="/account/membership">View membership</Link></main>;
  if (await canStartSubscriptionCheckout()) {
    const now = new Date();
    const plans = await prisma.subscriptionPlanVersion.findMany({ where: { status: "ACTIVE", program: { subjectType: "CUSTOMER", status: "ACTIVE" }, currency: "ZAR", priceAmount: { gt: 0 }, contractTermType: "ROLLING_MONTH_TO_MONTH", AND: [{ OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] }, { OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] }] }, select: { publicReference: true, displayName: true, shortDescription: true, priceAmount: true }, orderBy: { priceAmount: "asc" }, take: 50 });
    return <main className="container-public py-16"><h1 className="text-3xl font-semibold">Membership plans</h1><p className="my-4">Review pricing and recurring billing terms before paying. Membership is optional.</p>{plans.length ? <div className="grid gap-4 md:grid-cols-2">{plans.map(p => <article className="border rounded p-5" key={p.publicReference}><h2 className="text-xl font-semibold">{p.displayName}</h2><p>{p.shortDescription}</p><p className="font-semibold mt-3">R{p.priceAmount.toFixed(2)} / month</p><SubscriptionCheckoutForm planReference={p.publicReference}/></article>)}</div> : <p>No published membership plan is available.</p>}</main>;
  }
  return (
    <main className="container-public py-16">
      <div className="max-w-2xl border-l-4 border-[var(--kt-public-signal)] bg-[var(--kt-public-canvas-secondary)] p-6">
        <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--kt-public-signal)]">Membership</p>
        <h1 className="mt-3 font-display text-3xl font-semibold text-[var(--kt-public-text-primary)]">Online membership checkout is not currently available.</h1>
        <p className="mt-4 leading-7 text-[var(--kt-public-text-secondary)]">No payment has been requested on this route. Contact KT Couriers for current information, or return to delivery services for a quote request.</p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link className="inline-flex min-h-11 items-center bg-[var(--kt-public-signal)] px-4 text-sm font-semibold text-[var(--kt-public-text-inverse)]" href="/contact">Contact KT Couriers</Link>
          <Link className="inline-flex min-h-11 items-center border border-[var(--kt-public-text-primary)] px-4 text-sm font-semibold" href="/membership">Membership information</Link>
        </div>
      </div>
    </main>
  );
}
