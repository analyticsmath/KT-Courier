import Link from "next/link";
import type { getStoreOperationsSnapshot } from "@/lib/services/admin-store-operations.service";
import type { StoreReportPeriod } from "@/lib/admin/store-reporting-period";

type Snapshot = Awaited<ReturnType<typeof getStoreOperationsSnapshot>>;
const PERIODS: Record<StoreReportPeriod, string> = {
  TODAY: "Today", THIS_WEEK: "This week", THIS_MONTH: "This month",
  "7_DAYS": "7 days", "30_DAYS": "30 days", "12_WEEKS": "12 weeks",
};
const LABELS: Record<string, string> = {
  WAITING_FOR_STORE: "Awaiting store review", ACCEPTED: "Accepted", PACKING: "Packing / ready",
  OUT_FOR_DELIVERY: "Out for delivery", DELIVERED: "Delivered", CANCELLED: "Cancelled",
  REFUNDED: "Refund completed", REQUIRES_ACTION: "Requires intervention",
  UNASSIGNED: "Unassigned orders", DRIVER_ACCEPTED: "Accepted by drivers", PAYMENT_FAILED: "Failed payment attempts",
};

export function StoreOperationsPanel({ snapshot, statusFilter, directory = {} }: { snapshot: Snapshot; statusFilter: string; directory?: Record<string, string> }) {
  const directoryQuery = { ...directory, status: statusFilter };
  const directoryHref = "/admin/stores?" + new URLSearchParams(directoryQuery).toString();
  const reportHref = "/admin/stores?" + new URLSearchParams({
    ...directoryQuery, period: snapshot.period, ...snapshot.customRange,
    ...(snapshot.drilldown && { bucket: snapshot.drilldown.bucket, orderPage: String(snapshot.drilldown.page) }),
  }).toString();
  const bucketHref = (bucket: string, page = 1) => {
    const params = new URLSearchParams({ ...directoryQuery, period: snapshot.period, bucket, orderPage: String(page) });
    if (snapshot.customRange) { params.set("from", snapshot.customRange.from); params.set("to", snapshot.customRange.to); }
    return "/admin/stores?" + params.toString() + "#store-order-drilldown";
  };
  return (
    <section className="space-y-6">
      <div id="seller-reviews" className="space-y-3">
        <h3 className="font-semibold">{snapshot.selectedSellerReview ? "Seller review from alert" : "Recent verified seller reviews"}</h3>
        {snapshot.selectedSellerReview && <Link href={reportHref} className="text-sm underline">View all recent seller reviews</Link>}
        {snapshot.recentSellerReviews.length ? snapshot.recentSellerReviews.map(review => <article key={review.id} className="rounded border p-3">
          <p className="text-sm font-semibold">{review.marketplaceStoreOrder.store.name} · {review.rating}/5 {review.rating <= 2 && <span className="text-[var(--kt-red)]">(Low rating)</span>}</p>
          <p className="text-xs">{review.marketplaceStoreOrder.publicReference} · {review.createdAt.toLocaleDateString("en-ZA", { timeZone: "Africa/Johannesburg" })}</p>
          <p className="mt-2 whitespace-pre-wrap text-sm">{review.body}</p>
          {review.response && <p className="mt-2 whitespace-pre-wrap text-sm"><strong>Seller response:</strong> {review.response}</p>}
        </article>) : <p className="text-sm">{snapshot.selectedSellerReview ? "The selected review was not found." : "No seller reviews in this period."}</p>}
      </div>
      <div className="space-y-3">
        <div>
          <h2 className="text-xl font-semibold text-[var(--kt-brand-navy)]">Store orders and paid product activity</h2>
          <p className="mt-1 text-sm text-[var(--kt-text-soft)]">{snapshot.windowLabel}</p>
        </div>
        <nav aria-label="Store performance reporting period" className="flex flex-wrap gap-2">
          {Object.entries(PERIODS).map(([period, label]) =>
            <Link key={period} href={directoryHref + "&period=" + period + (snapshot.drilldown ? "&bucket=" + snapshot.drilldown.bucket : "")}
              aria-current={!snapshot.customRange && snapshot.period === period ? "page" : undefined}
              className={"rounded-full border px-3 py-2 text-sm font-medium " +
                (!snapshot.customRange && snapshot.period === period ? "border-[var(--kt-brand-navy)] bg-[var(--kt-brand-navy)] text-white" : "border-[var(--kt-border)]")}>
              {label}
            </Link>,
          )}
        </nav>
        <form action="/admin/stores" method="get" className="flex flex-wrap items-end gap-3 text-sm">
          {Object.entries(directoryQuery).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
          {snapshot.drilldown && <input type="hidden" name="bucket" value={snapshot.drilldown.bucket} />}
          <label className="flex flex-col gap-1">From (SAST)<input className="rounded border border-[var(--kt-border)] p-2" type="date" name="from" defaultValue={snapshot.customRange?.from} required /></label>
          <label className="flex flex-col gap-1">To (SAST)<input className="rounded border border-[var(--kt-border)] p-2" type="date" name="to" defaultValue={snapshot.customRange?.to} required /></label>
          <button type="submit" className="eo-filter-submit">Apply date range</button>
        </form>
      </div>
      <dl className="grid gap-3 sm:grid-cols-3">
        {[
          ["Stores added in period", String(snapshot.newStores)],
          ["Store products added in period", String(snapshot.newProducts)],
          ["Store orders in period", String(snapshot.totalStoreOrders)],
          ["Store accounts · all dates", String(snapshot.accountCounts.total)],
          ["Store products · all dates", String(snapshot.totalProducts)],
          ["Active accounts now", String(snapshot.accountCounts.active)],
          ["Awaiting approval now", String(snapshot.accountCounts.pending)],
          ["Failed payment attempts", String(snapshot.failedMarketplacePaymentAttempts)],
          ["Action-required orders", String(snapshot.counts.REQUIRES_ACTION)],
        ].map(([label, value]) => <div key={label} className="rounded-xl border border-[var(--kt-border)] bg-[var(--kt-surface-muted)] p-4">
          <dt className="text-xs text-[var(--kt-text-soft)]">{label}</dt>
          <dd className="mt-1 text-xl font-semibold tabular-nums">{value}</dd>
        </div>)}
      </dl>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3">
          <h3 className="font-semibold">Operational order statuses</h3>
          <dl className="divide-y divide-[var(--kt-border)] rounded-xl border border-[var(--kt-border)] px-4">
            {Object.entries({ ...snapshot.counts, UNASSIGNED: snapshot.unassignedCount, DRIVER_ACCEPTED: snapshot.driverAcceptedCount, PAYMENT_FAILED: snapshot.failedMarketplacePaymentAttempts }).map(([key, value]) =>
              <div key={key} className="flex justify-between gap-3 py-3 text-sm">
                <dt><Link className="underline" href={bucketHref(key)}>{LABELS[key] ?? key}</Link></dt><dd className="font-semibold tabular-nums">{value}</dd>
              </div>,
            )}
          </dl>
        </div>
        <div className="space-y-3">
          <h3 className="font-semibold">Top 10 stores by number of paid orders</h3>
          {snapshot.paidTopStores.length ? <ol className="divide-y divide-[var(--kt-border)] rounded-xl border border-[var(--kt-border)] px-4">
            {snapshot.paidTopStores.map(row =>
              <li key={row.id} className="flex justify-between gap-4 py-3 text-sm">
                <div><Link href={"/admin/stores/" + encodeURIComponent(row.id)} className="font-semibold underline">{row.name}</Link>
                  <span className="block text-xs text-[var(--kt-text-soft)]">{row.paidStoreOrders} paid store orders</span></div>
                <span className="font-semibold tabular-nums">R {row.merchandise}</span>
              </li>)}
          </ol> : <p className="text-sm text-[var(--kt-text-soft)]">No verified paid store sales in this period.</p>}
        </div>
        <div className="space-y-3 lg:col-span-2">
          <h3 className="font-semibold">Top 10 items by units in paid orders</h3>
          {snapshot.paidTopItems.length ? <div className="overflow-x-auto rounded-xl border border-[var(--kt-border)]">
            <table className="min-w-full text-sm"><thead className="bg-[var(--kt-surface-muted)]"><tr>
              <th scope="col" className="px-4 py-3 text-left">Item</th>
              <th scope="col" className="px-4 py-3 text-left">Store</th>
              <th scope="col" className="px-4 py-3 text-right">Units</th>
              <th scope="col" className="px-4 py-3 text-right">Paid merchandise</th>
            </tr></thead><tbody className="divide-y divide-[var(--kt-border)]">
              {snapshot.paidTopItems.map(item => <tr key={item.reference + ":" + item.storeId}>
                <td className="px-4 py-3">{item.title}</td>
                <td className="px-4 py-3">{item.storeName}</td>
                <td className="px-4 py-3 text-right tabular-nums">{item.units}</td>
                <td className="px-4 py-3 text-right tabular-nums">R {item.sales}</td>
              </tr>)}
            </tbody></table>
          </div> : <p className="text-sm text-[var(--kt-text-soft)]">No verified paid items in this period.</p>}
        </div>
        <div className="space-y-3 lg:col-span-2">
          <h3 className="font-semibold">Top 10 customer-rated items</h3>
          {snapshot.topRatedItems.length ? <div className="overflow-x-auto rounded-xl border border-[var(--kt-border)]">
            <table className="min-w-full text-sm"><thead><tr>
              <th scope="col" className="p-3 text-left">Item</th><th scope="col" className="p-3 text-left">Store</th>
              <th scope="col" className="p-3 text-right">Average rating</th><th scope="col" className="p-3 text-right">Reviews</th>
            </tr></thead><tbody>{snapshot.topRatedItems.map(item => <tr className="border-t" key={item.reference + ":" + item.storeId}>
              <td className="p-3">{item.title}</td><td className="p-3">{item.storeName}</td>
              <td className="p-3 text-right">{item.rating}/5</td><td className="p-3 text-right">{item.reviewCount}</td>
            </tr>)}</tbody></table>
          </div> : <p className="text-sm">No verified product reviews in this period.</p>}
        </div>
      </div>
      <div className="space-y-3">
        <h3 className="font-semibold">{snapshot.selectedProductReview ? "Product review from alert" : "Recent verified product reviews"}</h3>
        {snapshot.selectedProductReview && <Link href={reportHref} className="text-sm underline">View all recent product reviews</Link>}
        {snapshot.recentReviews.length ? snapshot.recentReviews.map(review => <article key={review.id} className="rounded border p-3">
          <p className="text-sm font-semibold">{review.orderLine.title} · {review.orderLine.marketplaceStoreOrder.store.name} · {review.rating}/5 {review.rating <= 2 && <span className="text-[var(--kt-red)]">(Low rating)</span>}</p>
          <p className="text-xs">{review.orderLine.marketplaceStoreOrder.publicReference} · {review.createdAt.toLocaleDateString("en-ZA", { timeZone: "Africa/Johannesburg" })}</p>
          <p className="mt-2 whitespace-pre-wrap text-sm">{review.body}</p>
        </article>) : <p className="text-sm">{snapshot.selectedProductReview ? "The selected review was not found." : "No product reviews in this period."}</p>}
      </div>
      {snapshot.drilldown && <div id="store-order-drilldown" className="space-y-3">
        <h3 className="font-semibold">{LABELS[snapshot.drilldown.bucket]} · {snapshot.drilldown.total} records</h3>
        <div className="overflow-x-auto rounded-xl border">
          <table className="min-w-full text-sm"><thead><tr><th className="p-3 text-left">Reference</th><th className="p-3 text-left">Store / payment</th><th className="p-3 text-left">Status</th><th className="p-3 text-right">Amount</th></tr></thead>
            <tbody>{snapshot.drilldown.rows.map(row => <tr key={row.id} className="border-t"><td className="p-3">{row.reference}</td><td className="p-3">{row.name}</td><td className="p-3">{row.status.replaceAll("_", " ")}</td><td className="p-3 text-right">R {row.amount}</td></tr>)}</tbody>
          </table>
        </div>
        {!snapshot.drilldown.rows.length && <p className="text-sm">No records on this page.</p>}
        <nav className="flex gap-4 text-sm" aria-label="Order detail pages">
          {snapshot.drilldown.page > 1 && <Link href={bucketHref(snapshot.drilldown.bucket, snapshot.drilldown.page - 1)}>Previous</Link>}
          {snapshot.drilldown.page * 50 < snapshot.drilldown.total && <Link href={bucketHref(snapshot.drilldown.bucket, snapshot.drilldown.page + 1)}>Next</Link>}
        </nav>
      </div>}
      <div className="space-y-1 text-xs leading-5 text-[var(--kt-text-soft)]">
        {snapshot.caveats.map(message => <p key={message}>{message}</p>)}
      </div>
    </section>
  );
}
