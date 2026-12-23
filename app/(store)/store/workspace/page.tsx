import Link from "next/link";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import {
  membershipAllows,
  type StoreModule,
} from "@/lib/client-platform/store-permissions";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
const sections: ReadonlyArray<[StoreModule, string, string]> = [
  ["orders", "Orders", "/store/orders"],
  ["deliveries", "New delivery", "/store/new-delivery"],
  ["products", "Products", "/store/catalog"],
  ["marketing.advertising", "Advertising", "/store/advertising"],
  ["marketing.promotions", "Promotions", "/store/promotions"],
  ["marketing.artwork", "Marketing artwork", "/store/marketing-media"],
  ["finance.earnings", "Earnings", "/store/earnings"],
  ["finance.reports", "Expenses", "/store/expenses"],
  ["settings", "Support access history", "/store/support-history"],
  ["reviews", "Reviews", "/store/reviews"],
  ["chat", "Support", "/store/support"],
  ["settings", "Business settings", "/store/profile"],
];
export default async function Page() {
  const a = await requireBusinessPage("/store/workspace");
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Business workspace"
        title={a.store.name}
        description={`Signed in as ${a.user.name ?? a.user.email}. Your account has access to the modules assigned by the business owner.`}
      />
      <nav className="grid gap-4 sm:grid-cols-2">
        {sections
          .filter(([m]) => a.owner || membershipAllows(a.permissions, m))
          .map(([, label, href]) => (
            <Link
              key={href}
              href={scopeStoreHref(href, a.store.id)}
              className="border border-[var(--eo-border)] rounded-[var(--eo-radius-panel)] p-6 font-semibold "
            >
              {label}
            </Link>
          ))}
      </nav>
    </ProtectedPageFrame>
  );
}
