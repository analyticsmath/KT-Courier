import Link from "next/link";
import type { Metadata } from "next";
import { StoreCinema } from "@/components/public-v2/marketplace/StoreCinema";
import { listStorefrontStores } from "@/lib/services/storefront-catalog.service";

export const metadata: Metadata = {
  title: "Independent Storefronts | KT Couriers Marketplace",
  description: "Browse published local merchant stores connected to the KT Couriers marketplace.",
};

export default async function StoresPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; page?: string | string[] }>;
}) {
  const params = await searchParams;
  const query = params.q;
  const q = typeof query === "string" ? query.slice(0, 80) : "";
  const page = typeof params.page === "string" && /^[1-9]\d{0,3}$/.test(params.page) ? Math.min(2084, Number(params.page)) : 1;
  const href = (n: number) => "/shop/stores?" + new URLSearchParams({ ...(q ? { q } : {}), page: String(n) }).toString();
  const stores = await listStorefrontStores({ query: q || undefined, limit: 49, offset: (page - 1) * 48 }).catch(() => null);
  if (!stores) return <main id="storefront-content" className="mx-auto max-w-3xl space-y-4 p-8"><h1 className="text-2xl font-bold">Store directory temporarily unavailable</h1><p>We could not load current storefronts. Please try again.</p><Link href={href(page)} className="underline">Retry store directory</Link></main>;
  return <main id="storefront-content">
    <StoreCinema mode="directory" query={q} stores={stores.slice(0, 48)} directoryPage={page} />
    {(page > 1 || stores.length > 48) && <nav aria-label="Store directory pages" className="mx-auto flex max-w-5xl items-center justify-center gap-6 p-6">
      {page > 1 && <Link href={href(page - 1)} className="underline">Previous page</Link>}
      <span>Page {page}</span>
      {stores.length > 48 && page < 2084 && <Link href={href(page + 1)} className="underline">Next page</Link>}
    </nav>}
  </main>;
}
