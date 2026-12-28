import { readCompanyContact } from "@/lib/public-site/company-contact.server";
import { EditorialMotion } from "@/components/public-v3/redesign/EditorialMotion";
import styles from "@/components/public-v3/foundation/utility-experience.module.css";
import { getCurrentUser } from "@/lib/auth/current-user";
import { redirect } from "next/navigation";
import { parcelBookingStepHref, parcelQuoteStartHref } from "@/lib/client-platform/parcel-booking-navigation";
import { PublicDeliveryQuoteForm } from "@/components/forms/PublicDeliveryQuoteForm";
import { listCustomerAddresses } from "@/lib/services/customer-addresses.service";
import { publicPageMetadata } from "@/lib/public-site/site-metadata";
export const metadata = publicPageMetadata({
  title: "Delivery quote",
  description: "Calculate your delivery price before creating an account.",
  route: "/quote",
});
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ reference?: string; workspace?: string; storeId?: string }>;
}) {
  const [u, p] = await Promise.all([getCurrentUser(), searchParams]);
  // Backwards compatible with quote links issued before the dedicated booking
  // page. Authenticated customers never return to the long quote form.
  if (p.reference && (u?.role === "CUSTOMER" || u?.role === "STORE")) {
    redirect(parcelBookingStepHref(p.reference, u.role === "STORE" || p.workspace === "store", p.storeId));
  }
  // Use the same verified pickup, membership checks and workspace selector
  // as a delivery started inside the store. Never quote an editable fallback.
  if (u?.role === "STORE" || (u?.role === "CUSTOMER" && p.workspace === "store")) {
    redirect(parcelQuoteStartHref(true, p.storeId));
  }
  const savedAddresses = u?.role === "CUSTOMER" ? await listCustomerAddresses(u.id).catch(() => []) : [];
  return (
    <EditorialMotion>
      <article className={styles.utility}>
        <div className={styles.inner}>
          <header className={styles.head}>
            <h1 data-split-heading className={styles.title}>
              Get a delivery quote.
            </h1>
            <p className={styles.description}>
              Enter your collection and destination addresses, choose a parcel
              size and service, and get a quote before you book. No account
              needed to start. At booking, choose online payment or cash on
              delivery only if approved for your route, service and amount.
            </p>
          </header>
          <div className={`${styles.body} ${styles.quoteBody}`}>
            <PublicDeliveryQuoteForm supportEmail={(await readCompanyContact()).supportEmail}
              signedIn={u?.role === "CUSTOMER"}
              needsCustomerSwitch={Boolean(u && u.role !== "CUSTOMER")}
              business={false}
              reference={p.reference}
              savedAddresses={savedAddresses}
            />
          </div>
        </div>
      </article>
    </EditorialMotion>
  );
}
