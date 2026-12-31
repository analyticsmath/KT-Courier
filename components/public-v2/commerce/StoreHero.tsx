import Image from "next/image";
import Link from "next/link";
import { marketplaceStoreCategoryHref } from "@/lib/public-marketplace/routes";
import { CommerceBreadcrumbs } from "./CommerceBreadcrumbs";
import type { MarketplaceStore } from "../marketplace/MarketplaceLanding";
import styles from "./commerce.module.css";

interface StoreCategory {
  reference: string;
  path: string;
  name: string;
  productCount?: number;
}

interface StoreHeroProps {
  store: MarketplaceStore & {
    ratingAverage?: number | null;
    ratingCount?: number;
    storeCategories?: readonly StoreCategory[];
  };
  qaMode?: boolean;
}

export function StoreHero({ store, qaMode = false }: StoreHeroProps) {
  const categories = store.storeCategories ?? [];
  const hours = store.tradingHours;
  const reviews = store.ratingCount ?? 0;

  return (
    <section aria-labelledby="store-title" className={styles.storeHeroWrapper}>
      <div className={styles.commerceInner}>
        <CommerceBreadcrumbs items={qaMode
          ? [{ label: "QA Storefront", href: "/shop/qa" }, { label: store.name }]
          : [{ label: "Shop", href: "/shop" }, { label: "Stores", href: "/shop/stores" }, { label: store.name }]}
        />
        <nav aria-label="Breadcrumb" className={styles.storeBack}>
          <Link href={qaMode ? "/shop/qa" : "/shop/stores"}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M14 8H2M7 3L2 8l5 5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {qaMode ? "Back to QA storefront" : "Back to stores"}
          </Link>
        </nav>
        <div className={styles.storeMasthead}>
          <div className={styles.storeProfile}>
            <div className={styles.storeIdentity}>
              {store.logoMediaReference && (
                <Image alt="" width={64} height={64} className={styles.storeLogo}
                  src={`/api/catalog/media/${store.logoMediaReference}`} />
              )}
              <div>
                <h1 className={styles.storeHeroName} id="store-title">{store.name}</h1>
                <p className={styles.storeMeta}>
                  <span>{store.publishedOfferCount} {store.publishedOfferCount === 1 ? "product" : "products"}</span>
                  {reviews > 0 && store.ratingAverage != null && (
                    <span><span aria-hidden="true">★ </span>{store.ratingAverage.toFixed(1)}/5 · {reviews} verified {reviews === 1 ? "review" : "reviews"}</span>
                  )}
                </p>
              </div>
            </div>
            {store.description && <p className={styles.storeHeroDesc}>{store.description}</p>}
            {hours && (
              <div className={styles.storeSchedule}>
                <div>
                  <h2>Trading hours <span>SAST</span></h2>
                  <dl>{hours.rows.map(row => (
                    <div key={row.days}><dt>{row.days}</dt><dd>{row.time}</dd></div>
                  ))}</dl>
                </div>
                {hours.collection && <div>
                  <h2>Courier collection</h2>
                  <p>{hours.collection}</p>
                </div>}
              </div>
            )}
          </div>
          {store.heroMediaReference && (
            <div className={styles.storeCover}>
              <Image alt="" fill priority sizes="(max-width: 767px) 100vw, (max-width: 1408px) 48vw, 660px"
                src={`/api/catalog/media/${store.heroMediaReference}`} />
            </div>
          )}
        </div>
        {categories.length > 0 && (
          <nav aria-label="Store categories" className={styles.storeCategoryNav}>
            {categories.map(cat => {
              const href = marketplaceStoreCategoryHref(store.slug, cat.path);
              return href ? <Link href={href} key={cat.reference}>
                {cat.name}
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M2 8h11M8 3l5 5-5 5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </Link> : null;
            })}
          </nav>
        )}
      </div>
    </section>
  );
}
