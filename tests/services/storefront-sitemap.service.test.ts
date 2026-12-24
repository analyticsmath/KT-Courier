import { beforeEach, describe, expect, it, test, vi } from "vitest";
import { source } from "@/tests/storefront/storefront-test-helpers";

const sitemapMocks = vi.hoisted(() => ({
  exposureAllowed: false,
  listCategories: vi.fn(),
  listStores: vi.fn(),
  listCollections: vi.fn(),
  search: vi.fn(),
}));

vi.mock("@/lib/storefront/storefront-production-lock", () => ({
  storefrontPublicExposureAllowed: () => sitemapMocks.exposureAllowed,
}));

vi.mock("@/lib/services/storefront-catalog.service", () => ({
  listStorefrontCategories: sitemapMocks.listCategories,
  listStorefrontStores: sitemapMocks.listStores,
  listStorefrontCollections: sitemapMocks.listCollections,
}));

vi.mock("@/lib/storefront/search/storefront-search-adapter", () => ({
  PostgresStorefrontSearchAdapter: class {
    search = sitemapMocks.search;
  },
}));

import { GET as readIndex } from "@/app/(public)/shop/sitemap-index/route";
import sitemap from "@/app/(public)/shop/sitemap";

test("sitemap service only reads current canonical adapter documents behind the source lock", () => {
  const sitemap = source("app/(public)/shop/sitemap.ts");
  expect(sitemap).toContain("PostgresStorefrontSearchAdapter");
  expect(sitemap).toContain("document.indexable");
  expect(sitemap).toContain("storefrontPublicExposureAllowed");
});

describe("storefront sitemap runtime behavior", () => {
  beforeEach(() => {
    sitemapMocks.exposureAllowed = false;
    sitemapMocks.listCategories.mockReset();
    sitemapMocks.listStores.mockReset();
    sitemapMocks.listCollections.mockReset().mockResolvedValue([]);
    sitemapMocks.search.mockReset();
  });

  it("returns no entries without querying canonical projections when public exposure is denied", async () => {
    await expect(sitemap({ id: Promise.resolve("products") })).resolves.toEqual(
      [],
    );

    expect(sitemapMocks.listCategories).not.toHaveBeenCalled();
    expect(sitemapMocks.listStores).not.toHaveBeenCalled();
    expect(sitemapMocks.search).not.toHaveBeenCalled();
  });

  it("serves the robots index and names the five generated XML routes only when exposed", async () => {
    expect(await (await readIndex()).text()).not.toContain("<loc>");
    sitemapMocks.exposureAllowed = true;
    const response = await readIndex();
    expect(response.headers.get("content-type")).toContain("application/xml");
    const xml = await response.text();
    expect(xml.match(/<loc>/g)).toHaveLength(5);
    for (const segment of ["categories", "products", "variants", "stores", "collections"]) {
      expect(xml).toContain(`/shop/sitemap/${segment}.xml</loc>`);
    }
  });

  it("includes later stores and variants without repeating duplicate offers", async () => {
    sitemapMocks.exposureAllowed = true;
    sitemapMocks.listStores.mockResolvedValueOnce(Array(100).fill({ slug: "tea-store" })).mockResolvedValueOnce([{ slug: "coffee-store" }]);
    const item = { indexable: true, productReference: "CP-TEA", productSlug: "tea", variantReference: "CV-500G" };
    sitemapMocks.search.mockResolvedValueOnce(Array(200).fill(item)).mockResolvedValueOnce([{ ...item, variantReference: "CV-1KG" }]);
    expect(await sitemap({ id: Promise.resolve("stores") })).toHaveLength(2);
    expect(await sitemap({ id: Promise.resolve("variants") })).toHaveLength(2);
    expect(sitemapMocks.listStores).toHaveBeenLastCalledWith({ limit: 100, offset: 100 });
    expect(sitemapMocks.search).toHaveBeenLastCalledWith({ limit: 200, offset: 200 });
  });

  it("emits only canonical category URLs", async () => {
    sitemapMocks.exposureAllowed = true;
    sitemapMocks.listCategories.mockResolvedValue([
      {
        path: "/groceries/fresh-produce",
        updatedAt: "2026-08-01T00:00:00.000Z",
      },
      { path: "/invalid path", updatedAt: "2026-08-01T00:00:00.000Z" },
    ]);

    await expect(
      sitemap({ id: Promise.resolve("categories") }),
    ).resolves.toEqual([
      expect.objectContaining({
        url: expect.stringMatching(
          /\/shop\/categories\/groceries\/fresh-produce$/,
        ),
      }),
    ]);
  });

  it("emits only canonical public store URLs", async () => {
    sitemapMocks.exposureAllowed = true;
    sitemapMocks.listStores.mockResolvedValue([
      { slug: "tea-store" },
      { slug: "invalid store" },
    ]);

    await expect(sitemap({ id: Promise.resolve("stores") })).resolves.toEqual([
      expect.objectContaining({
        url: expect.stringMatching(/\/shop\/stores\/tea-store$/),
      }),
    ]);
  });

  it("emits deduplicated indexable product URLs and canonical variant URLs", async () => {
    sitemapMocks.exposureAllowed = true;
    sitemapMocks.search.mockResolvedValue([
      {
        indexable: true,
        productReference: "CP-TEA",
        productSlug: "rooibos-tea",
        variantReference: "CV-500G",
        sourceUpdatedAt: "2026-08-01T00:00:00.000Z",
      },
      {
        indexable: true,
        productReference: "CP-TEA",
        productSlug: "rooibos-tea",
        variantReference: "CV-1KG",
        sourceUpdatedAt: "2026-08-01T00:00:00.000Z",
      },
      {
        indexable: false,
        productReference: "CP-NOT-INDEXABLE",
        productSlug: "hidden-tea",
        variantReference: "CV-HIDDEN",
        sourceUpdatedAt: "2026-08-01T00:00:00.000Z",
      },
    ]);

    await expect(
      sitemap({ id: Promise.resolve("products") }),
    ).resolves.toHaveLength(1);
    await expect(sitemap({ id: Promise.resolve("variants") })).resolves.toEqual(
      [
        expect.objectContaining({
          url: expect.stringMatching(
            /\/shop\/products\/rooibos-tea-CP-TEA\/CV-500G$/,
          ),
        }),
        expect.objectContaining({
          url: expect.stringMatching(
            /\/shop\/products\/rooibos-tea-CP-TEA\/CV-1KG$/,
          ),
        }),
      ],
    );
  });

  it("returns no collection URLs when the canonical collection projection is empty", async () => {
    sitemapMocks.exposureAllowed = true;

    await expect(
      sitemap({ id: Promise.resolve("collections") }),
    ).resolves.toEqual([]);
    expect(sitemapMocks.search).not.toHaveBeenCalled();
  });

  it("preserves canonical projection failures", async () => {
    sitemapMocks.exposureAllowed = true;
    sitemapMocks.search.mockRejectedValue(new Error("database unavailable"));

    await expect(sitemap({ id: Promise.resolve("products") })).rejects.toThrow(
      "database unavailable",
    );
  });
});
