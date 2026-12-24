import Link from "next/link";
import type { StorefrontEligibilityDiagnostic } from "@/lib/production-readiness/storefront-diagnostics";

type StoreCounts = Pick<StorefrontEligibilityDiagnostic, "publiclyCertifiedActiveStores" | "nonQaActiveStores">;

// Keep seller availability separate from the payment switch. A slow or
// unavailable catalogue diagnostic must never prevent use of that control.
export function MarketplaceAvailability({ counts }: { counts: StoreCounts | null }) {
  const visible = counts?.publiclyCertifiedActiveStores;
  return <section aria-label="Marketplace availability" className="space-y-1 text-sm">
    <h2 className="font-semibold text-[var(--kt-brand-navy)]">Public marketplace</h2>
    <p role="status">
      {counts === null ? "Store availability could not be checked. Refresh to try again."
        : counts.nonQaActiveStores === 0 ? "There are no active stores to publish."
        : visible === 0 ? `None of the ${counts.nonQaActiveStores} active stores are available to shoppers. Review each store’s collection address, seller approval, trading hours, commission and stock before checkout certification.`
        : `${visible} of ${counts.nonQaActiveStores} active stores visible to shoppers. Checkout still checks each basket and delivery address.`}
    </p>
    <Link className="inline-block py-2 underline" href={counts?.nonQaActiveStores === 0 ? "/admin/stores?status=PENDING" : "/admin/stores?status=CHECKOUT_BLOCKED"}>
      {counts?.nonQaActiveStores === 0 ? "Review store applications" : "Review stores that need checkout setup"}
    </Link>
    {counts && counts.nonQaActiveStores > 0 && <Link className="block w-fit py-2 underline" href="/admin/stores/readiness-census?filter=ACTIVE">
      View setup requirements for all {counts.nonQaActiveStores} active stores
    </Link>}
  </section>;
}
