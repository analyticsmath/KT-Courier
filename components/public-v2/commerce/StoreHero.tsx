import Image from "next/image";
import Link from "next/link";
import { marketplaceStoreCategoryHref } from "@/lib/public-marketplace/routes";
import { CommerceBreadcrumbs } from "./CommerceBreadcrumbs";
import { homeMedia } from "@/components/public-v2/home/home-media";
import styles from "./commerce.module.css";

interface StoreCategory {
  reference: string;
  path: string;
  name: string;
  productCount?: number;
}

interface StoreHeroProps {
  store: {
    slug: string;
    name: string;
    description?: string;
    logoMediaReference?: string;
    heroMediaReference?: string;
    publishedOfferCount: number;
    ratingAverage?: number | null;
    ratingCount?: number;
    operatingHoursSummary?: string | null;
    storeCategories?: readonly StoreCategory[];
  };
  qaMode?: boolean;
}

export function StoreHero({ store, qaMode = false }: StoreHeroProps) {
  const categories = store.storeCategories ?? [];

  return (
    <section aria-labelledby="store-title" className={styles.storeHeroWrapper}>
      {/* Background Hero Media */}
      <div className={styles.storeHeroBackgroundMedia}>
        <Image
          alt={store.name}
          fill
          priority
          sizes="100vw"
          src={
            store.heroMediaReference
              ? `/api/catalog/media/${store.heroMediaReference}`
              : homeMedia.merchantPrepare.src
          }
          style={{ objectFit: "cover" }}
        />
      </div>

      {/* Brand Identity & Breadcrumbs Plane */}
      <div className={styles.commerceInner} style={{ position: "relative", zIndex: 5 }}>
        <div className={styles.storeHeroContentOverlay}>
          <CommerceBreadcrumbs
            items={
              qaMode
                ? [{ label: "QA Storefront", href: "/shop/qa" }, { label: store.name }]
                : [{ label: "Shop", href: "/shop" }, { label: "Stores", href: "/shop/stores" }, { label: store.name }]
            }
          />

          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            {store.logoMediaReference && (
              <div className={styles.merchantLogoFrame} style={{ width: 56, height: 56 }}>
                <Image
                  alt={`${store.name} logo`}
                  fill
                  sizes="56px"
                  src={`/api/catalog/media/${store.logoMediaReference}`}
                  style={{ objectFit: "cover" }}
                />
              </div>
            )}
            <div>
              <h1 className={styles.storeHeroName} id="store-title">
                {store.name}
              </h1>
              <span style={{ fontSize: "0.85rem", color: "var(--kt-public-text-muted)" }}>
                {store.publishedOfferCount} {store.publishedOfferCount === 1 ? "product" : "products"} listed
              </span>
              {store.operatingHoursSummary && (
                <p style={{ fontSize: "0.85rem", marginTop: 4, color: "var(--kt-public-text-muted)" }}>
                  Trading &amp; collection hours: <strong>{store.operatingHoursSummary}</strong>
                </p>
              )}
              <div aria-label={store.ratingCount ? `Customer store rating ${store.ratingAverage} out of 5 from ${store.ratingCount} verified marketplace seller reviews` : "No verified store ratings yet"} style={{ fontSize: "0.875rem", marginTop: 6, color: "var(--kt-public-text-muted)" }}>
                {store.ratingCount && store.ratingAverage != null
                  ? <><span aria-hidden="true">★</span> <strong>{store.ratingAverage.toFixed(1)}/5</strong> · {store.ratingCount} verified {store.ratingCount === 1 ? "review" : "reviews"}</>
                  : "No verified store reviews yet"}
              </div>
            </div>
          </div>

          {store.description && (
            <p className={styles.storeHeroDesc}>{store.description}</p>
          )}

          {categories.length > 0 && (
            <nav aria-label="Store categories" className={styles.storeCategoryNav}>
              {categories.map((cat) => {
                const href = marketplaceStoreCategoryHref(store.slug, cat.path);
                if (!href) return null;
                return (
                  <Link
                    className={styles.subcategoryTile}
                    href={href}
                    key={cat.reference}
                  >
                    <span>{cat.name}</span>
                  </Link>
                );
              })}
            </nav>
          )}
        </div>
      </div>
    </section>
  );
}
