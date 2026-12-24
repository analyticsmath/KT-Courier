import { canonicalUrl } from "@/lib/public-site/site-origin";
import { storefrontPublicExposureAllowed } from "@/lib/storefront/storefront-production-lock";
import { generateSitemaps } from "../sitemap";

export const dynamic = "force-dynamic";

// Next generates /shop/sitemap/<segment>.xml. Advertise those child files at
// the stable index URL already named by robots.txt.
export async function GET() {
  const segments = storefrontPublicExposureAllowed() ? await generateSitemaps() : [];
  const links = segments.map(({ id }) => {
    const url = canonicalUrl(`/shop/sitemap/${encodeURIComponent(id)}.xml`);
    return `<sitemap><loc>${url}</loc></sitemap>`;
  });
  return new Response([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...links,
    "</sitemapindex>",
  ].join("\n"), { headers: { "Content-Type": "application/xml; charset=utf-8" } });
}
