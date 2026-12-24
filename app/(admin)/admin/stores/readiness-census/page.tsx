import Link from "next/link";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPagination } from "@/components/protected-v2/data/FilterAndPagination";
import { CENSUS_FILTERS, parseCensusFilter, readStoreReadinessCensus } from "@/lib/admin/store-readiness-census";

const route = "/admin/stores/readiness-census";
export default async function StoreReadinessCensusPage({ searchParams }: { searchParams: Promise<{ filter?: string; page?: string }> }) {
  await requireAdminPagePermission(PERMISSIONS.STORES_READ);
  const query = await searchParams;
  const filter = parseCensusFilter(query.filter);
  const census = await readStoreReadinessCensus({ filter, page: Number(query.page), pageSize: 25 }).catch(() => null);
  const href = (page: number) => `${route}?filter=${filter}&page=${page}`;
  return <ProtectedPageFrame>
    <ProtectedPageHeader title="Store readiness census" description="Reconcile all registered stores against current checkout evidence and the authoritative public directory query. This read-only report never publishes or alters a store." actions={<Link className="eo-table-action" href="/admin/stores">Back to stores</Link>} />
    {!census ? <OperationalPanel title="Census unavailable"><p role="alert">The complete report could not be read. No partial counts are shown.</p><Link className="underline" href={href(1)}>Retry census</Link></OperationalPanel> : <>
      <OperationalPanel title="Fleet totals" description={`Snapshot checked ${new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" }).format(new Date(census.asOf))} SAST. Public and exception counts can overlap; QA and disabled accounts are separated.`}>
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Object.entries(census.counts).map(([key,value]) => <div key={key} className="rounded-lg border p-3"><dt className="text-sm capitalize">{key}</dt><dd className="text-2xl font-semibold">{value}</dd></div>)}
        </dl>
      </OperationalPanel>
      <OperationalPanel title="Commercial exceptions in this filter" description={`Across all pages for ${filter.toLowerCase().replaceAll("_", " ")} (${census.total} stores). A store may have several issues. QA and disabled accounts are excluded from these counts.`}>
        {census.reasons.length ? <ul className="grid gap-2 sm:grid-cols-2">{census.reasons.map(({reason,count}) => <li key={reason} className="flex justify-between gap-3 rounded border p-2 text-sm"><span>{reason}</span><strong>{count}</strong></li>)}</ul> : <p>No exceptions for non-QA, non-disabled stores in this snapshot.</p>}
      </OperationalPanel>
      <OperationalPanel title="Store-by-store evidence">
        <nav className="eo-filter-chips mb-3" aria-label="Store readiness census filters">
          {CENSUS_FILTERS.map(value => <Link key={value} href={`${route}?filter=${value}`} aria-current={filter === value ? "page" : undefined} className={filter === value ? "is-active" : undefined}>{value === "FOLLOW_UP_DUE" ? "Follow-up due" : value.toLowerCase()}</Link>)}
        </nav>
        <p className="text-sm mb-3">{census.total} matching stores. Export the exact filter in bounded pages of 250. Each export is a new snapshot.</p>
        <div className="flex flex-wrap gap-3 mb-4">{Array.from({ length: Math.min(15, Math.ceil(census.total / 250)) }, (_,n) => n+1).map(n => <a key={n} className="underline text-sm" href={`/api/admin/stores/readiness-census?filter=${filter}&format=csv&page=${n}`}>CSV page {n}</a>)}
          {Math.ceil(census.total / 250) > 15 && <form action="/api/admin/stores/readiness-census" method="get" className="flex flex-wrap gap-2"><input type="hidden" name="filter" value={filter}/><input type="hidden" name="format" value="csv"/><label>CSV page <input name="page" type="number" className="w-24 border rounded px-2" min={1} max={Math.ceil(census.total / 250)} defaultValue={16}/></label><button className="underline" type="submit">Export</button></form>}
        </div>
        <div className="overflow-x-auto"><table className="w-full text-sm text-left"><thead><tr><th className="p-2">Store</th><th className="p-2">Account / public query</th><th className="p-2">Owner contact evidence</th><th className="p-2">Last reviews</th><th className="p-2">Exceptions</th><th className="p-2">Action</th></tr></thead><tbody>
          {census.rows.map(row => <tr key={row.storeId} className="border-t align-top"><td className="p-2 break-all"><strong>{row.slug}</strong><p className="text-xs">{row.reference}</p></td><td className="p-2">{row.isQa ? "QA · " : ""}{row.status}<p>{row.publicDiscoverable ? "Discoverable" : "Not discoverable"}</p><p className="text-xs">{row.offers.published} published offers · {row.offers.searchable} searchable documents · {row.offers.current} current offers · {row.offers.sellable} with sufficient stock</p></td><td className="p-2">{row.contactStatus.replaceAll("_"," ").toLowerCase()}<p>Contact: {row.outreachStatus.replaceAll("_"," ").toLowerCase()} · {row.followUpAssigned ? "assigned" : "unassigned"}</p>{row.nextContactDate && <p>{row.followUpDue ? "Due" : "Next contact"} {row.nextContactDate} SAST</p>}</td><td className="p-2 text-xs">Certificate: {row.certificationAt?.slice(0,10) ?? "None"}<p>Projection: {row.projectionAt?.slice(0,10) ?? "None"}</p></td><td className="p-2">{row.blockers.length ? <ul className="list-disc pl-4">{row.blockers.map(reason => <li key={reason}>{reason}</li>)}</ul> : "No recorded exception"}</td><td className="p-2"><Link className="underline" href={row.repairHref}>Review and repair</Link></td></tr>)}
          {!census.rows.length && <tr><td colSpan={6} className="p-6 text-center">No matching records.</td></tr>}
        </tbody></table></div>
        <ProtectedPagination currentPage={census.page} pageCount={Math.max(1, Math.ceil(census.total / census.pageSize))} hrefForPage={href}/>
      </OperationalPanel>
    </>}
  </ProtectedPageFrame>;
}
