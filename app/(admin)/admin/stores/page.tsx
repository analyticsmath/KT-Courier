import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedPagination } from "@/components/protected-v2/data/FilterAndPagination";
import { ProtectedState } from "@/components/protected-v2/feedback/ProtectedState";
import { ProtectedStatus, type ProtectedStatusTone } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getStoreStatusConfig } from "@/lib/constants/statuses";
import { readStoreApplicationFollowUpSummaries } from "@/lib/admin/store-application-follow-up";
import { listStores } from "@/lib/services/admin-stores.service";
import { StoreCheckoutBatchPreparation } from "@/components/admin/StoreCheckoutBatchPreparation";
import { StoreAccountStatusActions } from "@/components/admin/StoreAccountStatusActions";
import { getStoreOperationsSnapshot, parseStoreReportingRange } from "@/lib/services/admin-store-operations.service";
import { StoreOperationsPanel } from "@/components/admin/StoreOperationsPanel";
import { parseStoreReportPeriod } from "@/lib/admin/store-reporting-period";
import { directoryViews, storeDirectoryViews, parseStoreDirectory, countFields, ratingChoices, type StoreDirectoryView } from "@/lib/admin/store-directory-filters";

export const metadata: Metadata = { title: "Store administration" };
function tone(variant: string): ProtectedStatusTone { return variant === "green" ? "success" : variant === "amber" ? "warning" : variant === "red" ? "danger" : variant === "blue" ? "information" : "neutral"; }

const PAGE_SIZE = 25;

export default async function AdminStoresPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireAdminPagePermission(PERMISSIONS.STORES_READ);
  const reportKeys = ["from", "to", "period", "bucket", "orderPage", "sellerReview", "productReview"];
  const filters: Record<string, string> = {};
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string" && ["status", "search", "rating", ...Object.keys(countFields), "page", ...reportKeys].includes(key)) filters[key] = value;
  }
  const { view: selectedFilter, fields, options } = parseStoreDirectory(filters, "PENDING");
  const report = Object.fromEntries(Object.entries(filters).filter(([key]) =>
    reportKeys.includes(key)));
  function filterHref(filter: StoreDirectoryView, page = 1) {
    const params = new URLSearchParams({ ...report, ...fields, status: filter });
    if (page > 1) params.set("page", String(page));
    return "/admin/stores?" + params.toString();
  }
  const requestedPage = Number(filters.page);
  const page = Number.isSafeInteger(requestedPage) && requestedPage >= 1 && (requestedPage - 1) * PAGE_SIZE <= 2_147_483_647 ? requestedPage : 1;
  const [{ data: stores, total }, canApprove, canReviewSellerIdentity, canManageRates, canReadOrderReports] = await Promise.all([
    listStores({ ...options, page, pageSize: PAGE_SIZE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.STORES_APPROVE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.LEGAL_DOCUMENTS_READ }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.PRICING_MANAGE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.ORDERS_READ }),
  ]);
  const now = new Date();
  const customRange = parseStoreReportingRange(filters.from, filters.to, now);
  const metrics = canReadOrderReports ? await getStoreOperationsSnapshot(user, parseStoreReportPeriod(filters.period), now, customRange, { bucket: filters.bucket, page: filters.orderPage, sellerReview: filters.sellerReview, productReview: filters.productReview }) : null;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (page > pageCount) redirect(filterHref(selectedFilter, pageCount));
  const followUps = await readStoreApplicationFollowUpSummaries(stores.map(store => store.id));
  return <ProtectedPageFrame className="eo-store-directory">
    <ProtectedPageHeader title="Stores" description={`${total} ${selectedFilter === "PENDING" ? "vendor account" : "store account"}${total === 1 ? "" : "s"}${selectedFilter === "PENDING" ? " pending approval" : selectedFilter === "NO_DEFAULT_PICKUP" ? " without a complete collection address" : selectedFilter === "CHECKOUT_BLOCKED" ? " requiring checkout setup" : " in this view"}.`}
      actions={<div className="flex flex-wrap gap-3"><Link href="/admin/stores/readiness-census" className="eo-table-action">Readiness census</Link>{user.role === "SUPER_ADMIN" && <Link href="/admin/super-admin" className="eo-table-action">Add or manage stores</Link>}</div>} />
    <nav aria-label="Store account status filters" className="eo-filter-chips">
      {directoryViews.map(filter => <Link aria-current={selectedFilter === filter ? "page" : undefined} className={selectedFilter === filter ? "is-active" : undefined} href={filterHref(filter)} key={filter}>{storeDirectoryViews[filter]}</Link>)}
    </nav>
    <form action="/admin/stores" method="get" key={filterHref(selectedFilter)} className="flex flex-wrap gap-2 items-end">
      <input type="hidden" name="status" value={selectedFilter} />
      {Object.entries(report).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <label className="text-sm flex flex-col gap-1">Find store<input type="search" name="search" defaultValue={fields.search} maxLength={100} className="rounded border p-2" placeholder="Store name, slug or contact" /></label>
      {Object.entries(countFields).map(([key, label]) => <label className="text-sm flex flex-col gap-1" key={key}>{label}
        <input type="number" min="0" max="2147483647" step="1" name={key} defaultValue={fields[key]} className="w-28 rounded border p-2" placeholder="Any" />
      </label>)}
      <label className="text-sm flex flex-col gap-1">Seller rating
        <select className="rounded border p-2" name="rating" defaultValue={fields.rating ?? ""}>
          <option value="">Any rating</option>
          {ratingChoices.map(value => <option value={value} key={value}>{value === "unrated" ? "Unrated" : value === "5" ? "5 stars" : value + " and above"}</option>)}
        </select>
      </label>
      <button type="submit" className="eo-filter-submit">Search</button>
      <Link className="eo-table-action" href={"/admin/stores?" + new URLSearchParams({ ...report, status: selectedFilter })}>Clear filters</Link>
    </form>
    {metrics && <OperationalPanel title="Store operations report">
      {(filters.from || filters.to) && !customRange && <p role="alert" className="text-sm">Invalid reporting dates. Select a range no longer than 366 days, starting on or before today. Showing the default period instead.</p>}
      <StoreOperationsPanel snapshot={metrics} statusFilter={selectedFilter} directory={{ ...fields, page: String(page) }} />
    </OperationalPanel>}
    {selectedFilter === "CHECKOUT_BLOCKED" && canApprove && canReadOrderReports && <OperationalPanel title="Prepare checkout certifications">
      <StoreCheckoutBatchPreparation isSuperAdmin={user.role === "SUPER_ADMIN"} key={filterHref(selectedFilter, page)} stores={stores.filter(store => store.status === "ACTIVE" && !store.isQaAcceptance).map(store => ({ id: store.id, name: store.name }))} />
    </OperationalPanel>}
    <OperationalPanel title={selectedFilter === "PENDING" ? "Vendor approvals" : "Store directory"} description="Pickup setup warnings identify missing saved collection, postal and map evidence. They are not confirmation that a delivery route, trading hours or marketplace payment is ready. Account approval and checkout remain separate gates."><EditorialTable caption="Store administration directory" mobileMode="stack" rows={stores} emptyState={<ProtectedState kind="empty" title={selectedFilter === "PENDING" ? "No vendor accounts are waiting for approval" : "No stores match this view"} description="New store accounts will appear here when their canonical registration has been completed." />} columns={[
    { id: "store", header: "Store", priority: "primary", cell: (store) => <div className="eo-store-identity"><Link href={`/admin/stores/${encodeURIComponent(store.id)}`}><strong>{store.name}</strong></Link><small>/{store.slug}</small></div> },
    { id: "owner", header: "Owner & contact", priority: "secondary", cell: (store) => <div className="eo-store-contact"><span>{store.ownerUser?.email ? <>{store.ownerUser.email.split("@")[0]}<wbr />@{store.ownerUser.email.split("@").slice(1).join("@")}</> : "Owner unavailable"}</span><small>{store.contactName ?? "Contact not supplied"}</small></div> },
    { id: "state", header: "Account status", priority: "primary", cell: (store) => { const state = getStoreStatusConfig(store.status); return <ProtectedStatus label={state.label} tone={tone(state.variant)} />; } },
    { id: "pickup", header: "Collection setup", priority: "secondary", cell: (store) => <div className="flex flex-col items-start gap-1"><ProtectedStatus label={store.pickupReadiness.checkoutPickupConfigured ? "Saved pickup recorded" : "Pickup setup required"} tone={store.pickupReadiness.checkoutPickupConfigured && store.pickupReadiness.missing.length === 0 ? "success" : "warning"} />{store.pickupReadiness.missing.length > 0 ? <small className="text-xs">{store.pickupReadiness.missing.join(" · ")}</small> : <small className="text-xs">Address evidence recorded; serviceability not yet verified</small>}{store.checkoutBlockers.length > 0 ? <small className="text-xs">Checkout blocked: {store.checkoutBlockers.join(" · ")}</small> : <small className="text-xs">Current publication evidence recorded; final customer route checked at checkout</small>}</div> },
    { id: "marketplace", header: "Marketplace", priority: "secondary", cell: (store) => <div className="text-sm"><p>{store.productCount} products · {store.marketplaceOrderCount} orders</p><small>{store.sellerRatingAverage === null ? "No verified seller ratings" : `${store.sellerRatingAverage.toFixed(1)}/5 · ${store.sellerRatingCount} reviews`}</small></div> },
    { id: "followup", header: "Follow-up", priority: "secondary", cell: (store) => { const followUp = followUps.get(store.id); return <div className="text-sm">
      {followUp?.requestedItem ? <p>Awaiting corrections</p> : store.status === "PENDING" && <p>{followUp?.submittedAt ? "Profile submitted" : "Profile draft"}</p>}
      <p>{followUp?.assigned ? "Assigned" : "Unassigned"}</p><small>{(followUp?.contactStatus ?? "NOT_CONTACTED").replaceAll("_", " ").toLowerCase()}</small>{followUp?.nextContactDate && <p>Next contact on {followUp.nextContactDate} SAST</p>}</div>; } },
    { id: "review", header: "Review", priority: "primary", cell: (store) => <Link href={`/admin/stores/${encodeURIComponent(store.id)}`} className="eo-table-action">{store.status === "PENDING" ? "Review application" : "View store"}</Link> },
    { id: "management", header: "Management", priority: "secondary", cell: (store) => <details className="eo-store-management"><summary>Manage store</summary><div>
      {user.role === "SUPER_ADMIN" ? <Link href={`/admin/business-support/${store.id}`}>Business support</Link> : null}
      {canManageRates ? store.status === "ACTIVE" ? <Link href={`/admin/pricing?storeId=${encodeURIComponent(store.id)}`}>Set delivery rate</Link> : <p>Delivery pricing requires an active account.</p> : null}
      {canReviewSellerIdentity ? <Link href={`/admin/stores/${store.id}/seller-identity`}>Verify seller identity</Link> : null}
      <p>Active stores appear in the shop when their details, products and checkout are approved.</p>
      {canApprove ? store.status === "PENDING" ? <Link href={`/admin/stores/${encodeURIComponent(store.id)}`}>Review before approval</Link> : <StoreAccountStatusActions key={store.updatedAt.toISOString()} expectedUpdatedAt={store.updatedAt.toISOString()} storeId={store.id} status={store.status} summaryLabel="Account status controls" /> : null}
    </div></details> },
  ]} /></OperationalPanel>
    <ProtectedPagination currentPage={page} pageCount={pageCount} hrefForPage={(nextPage) => filterHref(selectedFilter, nextPage)} />
  </ProtectedPageFrame>;
}
