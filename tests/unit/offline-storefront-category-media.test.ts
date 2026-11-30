import { describe, expect, it } from "vitest";
import {
  isOfflineStorefrontCategoryMediaRequest,
  OFFLINE_STOREFRONT_CATEGORY_MEDIA_FIXTURE,
} from "../e2e/fixtures/offline-storefront-category-media";
import { existsSync } from "node:fs";

function request(url: string, resourceType = "image") {
  return {
    url: () => url,
    resourceType: () => resourceType,
  };
}

describe("offline storefront category media fixture", () => {
  it("uses an existing checked-in visual fixture", () => {
    expect(existsSync(OFFLINE_STOREFRONT_CATEGORY_MEDIA_FIXTURE)).toBe(true);
  });

  it("matches only the configured Cloudinary category image host and path", () => {
    expect(isOfflineStorefrontCategoryMediaRequest(request(
      "https://res.cloudinary.com/q8gbzml2/image/upload/f_auto/kt-courier/category-2026/groceries.webp",
    ))).toBe(true);
    expect(isOfflineStorefrontCategoryMediaRequest(request(
      "https://res.cloudinary.com/q8gbzml2/image/upload/f_auto/kt-courier/category-2026/groceries.webp",
      "script",
    ))).toBe(false);
    expect(isOfflineStorefrontCategoryMediaRequest(request(
      "https://res.cloudinary.com/another-account/image/upload/f_auto/kt-courier/category-2026/groceries.webp",
    ))).toBe(false);
    expect(isOfflineStorefrontCategoryMediaRequest(request(
      "https://example.test/q8gbzml2/image/upload/f_auto/kt-courier/category-2026/groceries.webp",
    ))).toBe(false);
    expect(isOfflineStorefrontCategoryMediaRequest(request(
      "https://res.cloudinary.com/q8gbzml2/image/upload/f_auto/kt-courier/catalog/products/phone.webp",
    ))).toBe(false);
  });

  it("matches the exact external source carried by Next image optimization", () => {
    const optimizerUrl = new URL("http://127.0.0.1:3200/_next/image");
    optimizerUrl.searchParams.set("url", "https://res.cloudinary.com/q8gbzml2/image/upload/f_auto/kt-courier/category-overrides/flowers.jpg");
    expect(isOfflineStorefrontCategoryMediaRequest(request(optimizerUrl.href))).toBe(true);

    optimizerUrl.searchParams.set("url", "https://example.test/image.webp");
    expect(isOfflineStorefrontCategoryMediaRequest(request(optimizerUrl.href))).toBe(false);
  });
});
