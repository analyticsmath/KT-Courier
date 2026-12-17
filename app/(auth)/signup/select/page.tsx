import { resolvePromotersGovernedReady } from "@/lib/promoters/production-readiness";
import type { Metadata } from "next";
import Link from "next/link";
import { AuthFlowLinks, AuthRouteIntro } from "@/components/public-v2/auth";
import styles from "@/components/public-v2/auth/auth-pages.module.css";

export const metadata: Metadata = {
  title: "Choose an account type",
  description: "Choose the KT Couriers account type that matches your delivery needs.",
  robots: { index: false, follow: false },
};

export default async function AccountTypeSelectPage() {
  const promotersOpen = await resolvePromotersGovernedReady().catch(() => false);
  return (
    <>
      <AuthRouteIntro eyebrow="New account" title="Choose an account type">
        Select the account that matches how you use KT Couriers.
      </AuthRouteIntro>
      <div className={styles.accountChoices}>
        <Link className={styles.accountChoice} href="/signup?role=customer">
          <span className={styles.accountChoiceTitle}>Customer account</span>
          <span className={styles.accountChoiceText}>Request and follow your deliveries.</span>
        </Link>
        <Link className={styles.accountChoice} href="/signup?role=store">
          <span className={styles.accountChoiceTitle}>Business account</span>
          <span className={styles.accountChoiceText}>Coordinate delivery requests for your store.</span>
        </Link>
        <Link className={styles.accountChoice} href="/signup?role=driver">
          <span className={styles.accountChoiceTitle}>Courier Driver account</span>
          <span className={styles.accountChoiceText}>Register as a delivery partner in the courier network.</span>
        </Link>
        {promotersOpen && <Link className={styles.accountChoice} href="/signup?role=promoter"><span className={styles.accountChoiceTitle}>KT50 Promoter account</span><span className={styles.accountChoiceText}>Apply to join the promoter programme.</span></Link>}
      </div>
      <AuthFlowLinks links={[{ href: "/login", label: "Already have an account? Sign in" }]} />
    </>
  );
}
