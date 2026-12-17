import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminCustomerLoyaltyAdjustmentForm } from "@/components/admin/AdminCustomerLoyaltyAdjustmentForm";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedPagination } from "@/components/protected-v2/data/FilterAndPagination";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { getUserDetail } from "@/lib/services/admin-users.service";
import { getAdminCustomerSummariesForUserIds } from "@/lib/services/admin-customer-directory.service";
import { CUSTOMER_HISTORY_MAX_PAGE, CUSTOMER_HISTORY_PAGE_SIZE, listAdminCustomerHistory, parseCustomerHistoryPage } from "@/lib/services/admin-customer-history.service";
import { formatDateTime } from "@/lib/utils/formatters";

export const metadata: Metadata = { title: "Customer account details" };

export default async function CustomerDetailPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ kind?: string; page?: string }>;
}) {
  const actor = await requireAdminPagePermission(PERMISSIONS.CUSTOMERS_READ);
  const { id } = await params;
  const filters = await searchParams;
  const kind = filters.kind === "marketplace" ? "marketplace" : "parcel";
  const page = parseCustomerHistoryPage(filters.page);
  const detail = await getUserDetail(id);
  if (!detail || detail.user.role !== "CUSTOMER") notFound();
  const [summaries, history, canAdjust, canReadOrders] = await Promise.all([
    getAdminCustomerSummariesForUserIds([id]),
    listAdminCustomerHistory({ customerUserId: id, kind, page }),
    actor.role === "SUPER_ADMIN" && hasPermission({ userId: actor.id, role: actor.role, permissionKey: PERMISSIONS.CUSTOMERS_UPDATE }),
    hasPermission({ userId: actor.id, role: actor.role, permissionKey: PERMISSIONS.ORDERS_READ }),
  ]);
  const summary = summaries.get(id);
  if (!summary || !history) notFound();
  const url = `/admin/users/${encodeURIComponent(id)}`;
  const active = detail.user.status === "ACTIVE";
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader title={detail.user.name ?? "Customer account"}
        breadcrumbs={[{ label: "Customers", href: "/admin/users?role=CUSTOMER" }, { label: "Customer details" }]}
        description="Account profile, parcel and marketplace orders, wallet balance and loyalty activity."
        actions={actor.role === "SUPER_ADMIN" && active ? <Link href={`${url}/wallet-credit`} className="eo-filter-submit">Credit wallet</Link> : undefined} />
      <OperationalPanel title="Account information">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm">
          <div><dt>Email</dt><dd className="font-semibold break-all">{detail.user.email}</dd></div>
          <div><dt>Phone</dt><dd className="font-semibold">{detail.user.phone ?? "Not provided"}</dd></div>
          <div><dt>Account status</dt><dd className="font-semibold">{detail.user.status}</dd></div>
          <div><dt>Registered</dt><dd className="font-semibold">{formatDateTime(detail.user.createdAt)}</dd></div>
          <div><dt>Email verified</dt><dd className="font-semibold">{detail.user.emailVerifiedAt ? "Yes" : "No"}</dd></div>
          <div><dt>Referral code</dt><dd className="font-semibold">{summary.referralCode ?? "Not issued"}</dd></div>
        </dl>
      </OperationalPanel>
      <OperationalPanel title="Customer activity and rewards">
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 text-sm">
          <div><dt>Parcel orders</dt><dd className="font-semibold">{summary.parcelOrderCount}</dd><dd>R{summary.parcelPaidSpendZar} paid</dd></div>
          <div><dt>Marketplace orders</dt><dd className="font-semibold">{summary.marketplaceOrderCount}</dd><dd>R{summary.marketplacePaidSpendZar} paid</dd></div>
          <div><dt>Total successful payments</dt><dd className="font-semibold">{history.paymentCount}</dd><dd>R{summary.totalPaidSpendZar} paid overall</dd></div>
          <div><dt>Available wallet</dt><dd className="font-semibold">R{summary.walletAvailableZar}</dd></div>
          <div><dt>Available loyalty points</dt><dd className="font-semibold">{summary.loyaltyAvailablePoints.toLocaleString("en-ZA")}</dd></div>
          <div><dt>Points debt</dt><dd className="font-semibold">{summary.loyaltyDebtPoints.toLocaleString("en-ZA")}</dd></div>
          <div><dt>Completed referrals</dt><dd className="font-semibold">{summary.referralsRewarded}</dd></div>
          <div><dt>Pending referrals</dt><dd className="font-semibold">{summary.referralsPending}</dd></div>
        </dl>
      </OperationalPanel>
      {canAdjust && active && <OperationalPanel title="Adjust loyalty points">
        <AdminCustomerLoyaltyAdjustmentForm customerUserId={id} />
      </OperationalPanel>}
      <OperationalPanel title="Order history" description={`${history.total} ${kind === "parcel" ? "parcel" : "marketplace"} orders`}>
        <nav aria-label="Customer order history type" className="mb-4 flex gap-4 text-sm">
          <Link className="underline" aria-current={kind === "parcel" ? "page" : undefined} href={`${url}?kind=parcel`}>Parcel orders</Link>
          <Link className="underline" aria-current={kind === "marketplace" ? "page" : undefined} href={`${url}?kind=marketplace`}>Marketplace orders</Link>
        </nav>
        <EditorialTable caption={`${kind === "parcel" ? "Parcel" : "Marketplace"} order history`} rows={history.rows} columns={[
          { id: "reference", header: "Order reference", cell: row => kind === "parcel" && canReadOrders ? <Link className="underline" href={`/admin/orders/${encodeURIComponent(row.id)}`}>{row.reference}</Link> : row.reference },
          { id: "status", header: "Status", cell: row => row.status },
          { id: "date", header: "Created", cell: row => formatDateTime(row.createdAt) },
          { id: "amount", header: kind === "parcel" ? "Quoted amount" : "Order total", align: "end", cell: row => row.amount === null ? "—" : `${row.currency} ${row.amount}` },
        ]} />
      </OperationalPanel>
      <ProtectedPagination currentPage={page} pageCount={Math.min(CUSTOMER_HISTORY_MAX_PAGE, Math.ceil(history.total / CUSTOMER_HISTORY_PAGE_SIZE))}
        hrefForPage={next => `${url}?kind=${kind}&page=${next}`} />
    </ProtectedPageFrame>
  );
}
