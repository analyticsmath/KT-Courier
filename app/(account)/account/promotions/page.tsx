import type { Metadata } from "next";
import { CustomerAction, CustomerPage } from "@/components/protected-v2/customer/CustomerPresentation";
import { EditorialTable, OperationalPanel } from "@/components/protected-v2";
import { OrdinaryReferralPanel } from "@/components/customer/OrdinaryReferralPanel";
import { requireRole } from "@/lib/auth/guards";
import { UserRole } from "@/types/db";
import { prisma } from "@/lib/db/prisma";
import { loadCustomerRewardPolicy } from "@/lib/rewards/customer-reward-configuration";
import { promotionsProductionReady } from "@/lib/promotions/production-lock";
import { formatCustomerDateTime, formatCustomerMoney } from "@/lib/customer-presentation/customer-order-presentation";

export const metadata: Metadata = { title: "Offers and referrals" };

export default async function PromotionsPage() {
  const user = await requireRole(UserRole.CUSTOMER);
  const now = new Date();
  const [policy, account, redemptions, cashback, cashbackHistory] = await Promise.all([
    loadCustomerRewardPolicy().catch(() => null),
    prisma.user.findUnique({ where: { id: user.id }, select: { createdAt: true } }),
    prisma.promotionRedemption.findMany({
      where: { customerUserId: user.id },
      select: { publicReference: true, status: true, discountAmount: true, createdAt: true, campaignVersion: { select: { campaign: { select: { name: true } } } } },
      orderBy: [{ createdAt: "desc" }, { publicReference: "asc" }],
      take: 50,
    }),
    prisma.customerCashbackOffer.findMany({ where: { status: "ACTIVE", approvedByUserId: { not: null }, activatedAt: { lte: now }, startsAt: { lte: now }, endsAt: { gt: now }, OR: [{ customerIds: { isEmpty: true } }, { customerIds: { has: user.id } }] }, select: { publicReference: true, name: true, description: true, mechanism: true, value: true, minimumAmount: true, maximumAmount: true, perCustomerLimit: true, endsAt: true }, orderBy: { endsAt: "asc" }, take: 50 }),
    prisma.customerCashbackEvaluation.findMany({ where: { userId: user.id, issuedAmount: { gt: 0 } }, select: { paymentId: true, paymentReference: true, status: true, issuedAmount: true, recoveredAmount: true, recoveryRequired: true, offer: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 50 }),
  ]);
  const expiresAt = policy && account ? new Date(account.createdAt.getTime() + policy.firstStoreValidDays * 86_400_000) : null;
  const offersOpen = promotionsProductionReady();
  return (
    <CustomerPage eyebrow="Account offers" title="Offers and referrals" description="Welcome discounts, referral rewards and your recorded marketplace promotion activity.">
      <OperationalPanel title="First store purchase" action={<CustomerAction href="/shop">Shop stores</CustomerAction>}>
        {policy && expiresAt ? <>
          <p>New customers may receive up to {formatCustomerMoney(policy.firstStoreDiscountZar, "ZAR")} off their first qualifying marketplace purchase. Minimum merchandise order: {formatCustomerMoney(policy.firstStoreMinimumZar, "ZAR")}. Once per customer; not valid on parcel delivery.</p>
          <p className="mt-2 text-sm">Your signup-based offer window {expiresAt <= new Date() ? "ended" : "ends"} {formatCustomerDateTime(expiresAt.toISOString())}. {!offersOpen ? "New promotions are currently unavailable." : "The checkout verifies previous use, order value and current eligibility before applying a discount."}</p>
        </> : <p>Current welcome-offer terms are unavailable. Checkout will not apply an unverified offer.</p>}
      </OperationalPanel>
      <OperationalPanel title="Marketplace coupons">
        <p>Enter an eligible coupon during marketplace checkout. Any applicable discount is confirmed against the current campaign rules and order; it is not a guaranteed wallet balance.</p>
        <div className="mt-3 flex flex-wrap gap-3"><CustomerAction href="/shop">Shop stores</CustomerAction><CustomerAction href="/account/wallet">My wallet</CustomerAction></div>
      </OperationalPanel>
      <OperationalPanel title="Cashback offers">
        {!offersOpen ? <p>New promotional purchases are currently unavailable. Existing earned rewards remain in your wallet.</p> : cashback.length ? <div className="grid gap-3 sm:grid-cols-2">{cashback.map(offer => <article key={offer.publicReference} className="rounded-lg border border-[var(--kt-border)] p-3">
          <h3 className="font-semibold">{offer.name}</h3>
          <p>{offer.mechanism === "PERCENTAGE" ? `${offer.value.toFixed(2)}% cashback` : `R ${offer.value.toFixed(2)} cashback`} · maximum R {offer.maximumAmount.toFixed(2)}</p>
          <p className="text-sm">{offer.description}</p>
          <p className="text-sm">Minimum net spend R {offer.minimumAmount.toFixed(2)} · {offer.perCustomerLimit} use(s) · ends {formatCustomerDateTime(offer.endsAt.toISOString())}</p>
        </article>)}</div> : <p>No current cashback offers for your account.</p>}
        <p className="mt-3 text-sm">Cashback is credited only after a qualifying completed order with verified external payment and any required reconciled cash. VAT, wallet-funded amounts and refunds are excluded. Limits and available offer budget apply. Only one offer per order; refunds or cancelled fulfilment may reduce or recover the award.</p>
      </OperationalPanel>
      <OperationalPanel title="My cashback activity">
        <EditorialTable caption="My cashback records" mobileMode="stack" rows={cashbackHistory.map(row => ({ ...row, id: row.paymentId }))} emptyState={<p>No cashback awards yet.</p>} columns={[
          { id: "offer", header: "Offer", cell: row => row.offer?.name ?? "Cashback" },
          { id: "reference", header: "Payment", cell: row => row.paymentReference },
          { id: "amount", header: "Wallet credit", cell: row => formatCustomerMoney(row.issuedAmount.toFixed(2), "ZAR") },
          { id: "recovered", header: "Recovered", cell: row => formatCustomerMoney(row.recoveredAmount.toFixed(2), "ZAR") },
          { id: "status", header: "Status", cell: row => row.status === "RECOVERY_REQUIRED" ? `Review needed · R ${row.recoveryRequired.toFixed(2)}` : row.status.replaceAll("_", " ") },
        ]} />
      </OperationalPanel>
      <OperationalPanel title="Refer and earn"><OrdinaryReferralPanel rewardZar={policy?.referralRewardZar ?? null} /></OperationalPanel>
      <OperationalPanel title="Recent marketplace promotion activity">
        <EditorialTable caption="Your recent promotion records" mobileMode="stack" rows={redemptions.map(row => ({ ...row, id: row.publicReference }))}
          emptyState={<p className="eo-table-empty" role="status">No recorded marketplace promotion redemptions yet.</p>}
          columns={[
            { id: "campaign", header: "Offer", cell: row => row.campaignVersion.campaign.name },
            { id: "date", header: "Date", cell: row => formatCustomerDateTime(row.createdAt.toISOString()) },
            { id: "recorded", header: "Recorded discount", cell: row => formatCustomerMoney(row.discountAmount.toFixed(2), "ZAR") },
            { id: "status", header: "Status", cell: row => row.status.replaceAll("_", " ") },
          ]} />
      </OperationalPanel>
    </CustomerPage>
  );
}
