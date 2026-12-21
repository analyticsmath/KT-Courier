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
  const [policy, account, redemptions] = await Promise.all([
    loadCustomerRewardPolicy().catch(() => null),
    prisma.user.findUnique({ where: { id: user.id }, select: { createdAt: true } }),
    prisma.promotionRedemption.findMany({
      where: { customerUserId: user.id },
      select: { publicReference: true, status: true, discountAmount: true, createdAt: true, campaignVersion: { select: { campaign: { select: { name: true } } } } },
      orderBy: [{ createdAt: "desc" }, { publicReference: "asc" }],
      take: 50,
    }),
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
