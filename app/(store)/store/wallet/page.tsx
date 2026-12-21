import Link from "next/link";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import { getStoreSpendingWallet } from "@/lib/services/store-spending-wallet-query.service";
import { EditorialTable, MetricTile, OperationalPanel, ProtectedPageFrame, ProtectedPageHeader, ProtectedPagination, ProtectedState } from "@/components/protected-v2";
import { formatCustomerDateTime, formatCustomerMoney } from "@/lib/customer-presentation/customer-order-presentation";

export default async function StoreWalletPage({ searchParams }: { searchParams: Promise<{ storeId?: string; page?: string }> }) {
  const query = await searchParams;
  const access = await requireBusinessPage("/store/wallet", query.storeId);
  const wallet = await getStoreSpendingWallet(access.user.id, access.store.id, Number(query.page ?? "1"));
  const storeQuery = `storeId=${encodeURIComponent(access.store.id)}`;
  const money = (amount: string | null) => amount === null ? "Unavailable" : formatCustomerMoney(amount, "ZAR");

  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Business finance" title="Delivery wallet" description={access.store.name} />
    {wallet.readable ? <>
      <div className="grid gap-3 sm:grid-cols-3">
        <MetricTile label="Available to spend" value={money(wallet.availableBalance)} description="Use eligible funds at parcel checkout" />
        <MetricTile label="Held funds" value={money(wallet.reservedBalance)} description="Funds held for checkout or financial review" />
        <MetricTile label="Refunds being held" value={money(wallet.refundHeldBalance)} description="Not spendable until released" />
      </div>
      <OperationalPanel title="Wallet activity" description="Posted additions and deductions from your delivery wallet. Balance after is calculated in statement order; marketplace earnings and payouts are separate.">
        <EditorialTable caption="Delivery wallet transactions" mobileMode="stack" rows={wallet.transactions}
          emptyState={<p className="eo-table-empty" role="status">No wallet transactions yet.</p>}
          columns={[
            { id: "date", header: "Posted", cell: row => formatCustomerDateTime(row.postedAt) },
            { id: "reference", header: "Reference", cell: row => row.reference },
            { id: "type", header: "Type", cell: row => row.type.replaceAll("_", " ") },
            { id: "actor", header: "Origin", cell: row => row.actor === "USER" ? "User operation" : "System" },
            { id: "amount", header: "Amount", align: "end", cell: row => (row.direction === "CREDIT" ? "+" : "−") + money(row.amount) },
            { id: "balance", header: "Balance after", align: "end", cell: row => money(row.statementBalanceAfter) },
          ]} />
        <ProtectedPagination currentPage={wallet.page} pageCount={wallet.pageCount} hrefForPage={page => `/store/wallet?${storeQuery}&page=${page}`} />
      </OperationalPanel>
    </> : <ProtectedState kind="unavailable" title="Wallet records unavailable" description="Your wallet is restricted or needs financial review. Contact support before attempting a wallet payment." />}
    <OperationalPanel title="Using your delivery wallet">
      <p>Referral rewards and eligible parcel refunds are delivery credit, not withdrawable marketplace earnings.</p>
      <Link className="eo-text-link mt-3 inline-block" href={`/store/new-delivery?${storeQuery}`}>Book a delivery</Link>
    </OperationalPanel>
  </ProtectedPageFrame>;
}
