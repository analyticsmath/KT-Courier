import Link from "next/link";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import { loadCustomerRewardPolicy } from "@/lib/rewards/customer-reward-configuration";
import { OrdinaryReferralPanel } from "@/components/customer/OrdinaryReferralPanel";
import { OperationalPanel, ProtectedPageFrame, ProtectedPageHeader } from "@/components/protected-v2";

export default async function StoreReferralsPage({ searchParams }: { searchParams?: Promise<{ storeId?: string }> }) {
  const { storeId } = (await searchParams) ?? {};
  const access = await requireBusinessPage("/store/referrals", storeId);
  const policy = await loadCustomerRewardPolicy().catch(() => null);
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Business growth" title="Refer and earn" description={access.store.name} />
    <OperationalPanel title="Store referral code">
      {access.owner && access.store.status === "ACTIVE"
        ? <><OrdinaryReferralPanel key={access.store.id} storeId={access.store.id} rewardZar={policy?.referralRewardZar ?? null} /><Link className="eo-text-link mt-4 inline-block" href={`/store/wallet?storeId=${encodeURIComponent(access.store.id)}`}>View delivery wallet and transactions</Link></>
        : <p>Only the owner of an active store can create and view its ordinary referral code.</p>}
    </OperationalPanel>
  </ProtectedPageFrame>;
}
