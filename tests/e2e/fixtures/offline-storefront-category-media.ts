import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Page, Request } from "@playwright/test";

export const OFFLINE_STOREFRONT_CATEGORY_MEDIA_FIXTURE = resolve(
  process.cwd(),
  "public/media/public/editorial/collection.webp",
);

const CLOUDINARY_CATEGORY_MEDIA_HOST = "res.cloudinary.com";
const CLOUDINARY_CATEGORY_MEDIA_UPLOAD_PATH = "/q8gbzml2/image/upload/";
const CURATED_CATEGORY_MEDIA_NAMESPACES = [
  "/kt-courier/category-2026/",
  "/kt-courier/category-overrides/",
] as const;

function isCuratedCategoryMediaPath(pathname: string): boolean {
  return pathname.startsWith(CLOUDINARY_CATEGORY_MEDIA_UPLOAD_PATH) &&
    CURATED_CATEGORY_MEDIA_NAMESPACES.some((namespace) => pathname.includes(namespace));
}

export function isOfflineStorefrontCategoryMediaRequest(
  request: Pick<Request, "url" | "resourceType">,
): boolean {
  if (request.resourceType() !== "image") return false;

  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url());
  } catch {
    return false;
  }

  if (
    requestUrl.protocol === "https:" &&
    requestUrl.hostname === CLOUDINARY_CATEGORY_MEDIA_HOST &&
    isCuratedCategoryMediaPath(requestUrl.pathname)
  ) {
    return true;
  }

  if (requestUrl.pathname !== "/_next/image") return false;

  const source = requestUrl.searchParams.get("url");
  if (!source) return false;

  try {
    const sourceUrl = new URL(source, requestUrl.origin);
    return sourceUrl.protocol === "https:" &&
      sourceUrl.hostname === CLOUDINARY_CATEGORY_MEDIA_HOST &&
      isCuratedCategoryMediaPath(sourceUrl.pathname);
  } catch {
    return false;
  }
}

export async function installOfflineStorefrontCategoryMediaFixture(page: Page): Promise<void> {
  if (!existsSync(OFFLINE_STOREFRONT_CATEGORY_MEDIA_FIXTURE)) {
    throw new Error("Checked-in offline storefront category media fixture is missing.");
  }

  await page.route("**/*", async (route) => {
    if (!isOfflineStorefrontCategoryMediaRequest(route.request())) {
      await route.continue();
      return;
    }

    await route.fulfill({ status: 200, path: OFFLINE_STOREFRONT_CATEGORY_MEDIA_FIXTURE });
  });
}
