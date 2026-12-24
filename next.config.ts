import type { NextConfig } from "next";
import { edgeRewrites, resolveEdgeOrigin } from "./lib/deployment/edge-routing";

// Evaluated before build/route discovery: unregistered previews cannot deploy.
const edgeOrigin = resolveEdgeOrigin(process.env);

// React's development tooling requires eval. It is never permitted in deployed
// production headers, even when a contradictory test flag is supplied.
const disposableBrowserDebugging = process.env.NODE_ENV !== "production"
  && process.env.KT_RUNTIME_ENV === "e2e"
  && process.env.KT_NETWORK_DISABLED === "true"
  && process.env.KT_E2E_PAYSTACK_ACCEPTANCE === "true";

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self' 'unsafe-inline'" + (disposableBrowserDebugging ? " 'unsafe-eval'" : "") + " https://*.googleapis.com https://maps.gstatic.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data: https://fonts.gstatic.com",
      "connect-src 'self' https:",
      "frame-src https://www.google.com https://maps.google.com",
      "worker-src 'self' blob:",
    ].join("; "),
  },
  // Prevents browsers from MIME-sniffing the content type
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Controls how much referrer info is sent with requests
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Prevents this page from being embedded in any frame (clickjacking protection)
  { key: "X-Frame-Options", value: "DENY" },
  // Driver GPS and proof capture require same-origin access and browser consent.
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(), geolocation=(self), payment=()",
  },
  ...(process.env.NODE_ENV === "production"
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=31536000; includeSubDomains",
        },
      ]
    : []),
];

export function parseBuildCpuOverride(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 64) {
    return undefined;
  }
  return parsed;
}

const buildCpuOverride = parseBuildCpuOverride(process.env.KT_NEXT_BUILD_CPUS);

const nextConfig: NextConfig = {
  async rewrites() {
    if (edgeOrigin) return edgeRewrites(edgeOrigin);
    // generateSitemaps reserves the metadata path during compilation, but
    // serves only child files. Keep the public index on the robots.txt URL.
    return {
      ...edgeRewrites(null),
      afterFiles: [{ source: "/shop/sitemap.xml", destination: "/shop/sitemap-index" }],
    };
  },
  output: "standalone",
  outputFileTracingIncludes: {
    "/api/orders/[id]/documents/[type]": [
      "./lib/shipment-documents/assets/**/*",
      "./public/images/kt-couriers/brand/icon-192.png",
    ],
    "/api/marketplace-orders/[reference]/store-orders/[storeOrderReference]/pod": [
      "./lib/shipment-documents/assets/**/*",
      "./public/images/kt-couriers/brand/icon-192.png",
    ],
  },
  deploymentId: process.env.DEPLOYMENT_VERSION || undefined,
  typescript: {
    // Keep build-time checking enabled alongside the dedicated typecheck.
    ignoreBuildErrors: false,
  },
  images: {
    formats: ["image/avif", "image/webp"],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
        pathname: "/q8gbzml2/image/upload/**",
      },
    ],
  },
  ...(buildCpuOverride !== undefined
    ? {
        experimental: {
          cpus: buildCpuOverride,
        },
      }
    : {}),
  async headers() {
    return [
      {
        source: "/payments/:path*",
        headers: [
          ...securityHeaders,
          { key: "Cache-Control", value: "no-store, max-age=0" },
          { key: "Pragma", value: "no-cache" },
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
        ],
      },
      {
        source: "/orders/:orderReference/payment",
        headers: [
          ...securityHeaders,
          { key: "Cache-Control", value: "no-store, max-age=0" },
          { key: "Pragma", value: "no-cache" },
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
        ],
      },
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
      {
        source: "/api/orders/:id/documents/:type",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "default-src 'none'; base-uri 'none'; object-src 'self' blob:; frame-ancestors 'none'; form-action 'none'",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
      {
        source: "/api/marketplace-orders/:reference/store-orders/:storeOrderReference/pod",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "default-src 'none'; base-uri 'none'; object-src 'self' blob:; frame-ancestors 'none'; form-action 'none'",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
      {
        source: "/admin/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "private, no-store, max-age=0, must-revalidate",
          },
        ],
      },
      {
        source: "/api/admin/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "private, no-store, max-age=0, must-revalidate",
          },
        ],
      },
    ];
  },
  async redirects() {
    return [
      // Legacy vendor entry points follow the protected store dashboard, which enforces role authorization.
      {
        source: "/vendor",
        destination: "/store",
        permanent: false,
      },
      {
        source: "/vendor/login",
        destination: "/store",
        permanent: false,
      },
      {
        source: "/admin/delivery-regions",
        destination: "/admin/regions",
        permanent: true,
      },
      {
        source: "/developer",
        destination: "/developers",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
