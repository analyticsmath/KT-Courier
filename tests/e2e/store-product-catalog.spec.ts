import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { login } from "./fixtures/auth";

async function read(page: Page, path: string) {
  const response = await page.request.get(path); expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store"); return response.json();
}
async function step(page: Page, name: string) { await page.getByRole("button", { name: new RegExp(name) }).click(); }
function deterministicProductPixels(width: number, height: number): Buffer {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      buf[i] = (x * 7 + y * 3) & 0xff;
      buf[i + 1] = (x * 5 + y * 11) & 0xff;
      buf[i + 2] = (x * 13 + y * 17) & 0xff;
    }
  }
  return buf;
}
for (const width of [1440, 390]) {
  test("store saves a complete listing atomically and replays a lost confirmation at " + width + "px", async ({ page }) => {
    test.setTimeout(90_000);
    if (!process.env.PLAYWRIGHT_BASE_URL) throw new Error("Run through the disposable E2E runner.");
    await page.setViewportSize({ width, height: 900 }); await login(page, "e2e-store@ktcouriers.local");
    const tag = randomUUID(); const title = "Disposable catalog product " + tag; const sku = "DISPOSABLE-" + tag.toUpperCase(); const modifierName = "Gift wrap " + tag;
    await page.goto("/store/catalog/products/new"); await expect(page.getByRole("heading", { name: "New product", exact: true })).toBeVisible();
    await step(page, "Review & save"); await page.getByRole("button", { name: "Save product draft", exact: true }).click();
    await expect(page.locator("#catalog-error-summary").getByRole("alert")).toContainText("Choose a category with an available product form.");
    await step(page, "Product details"); await expect(page.getByLabel("Product type", { exact: true })).toHaveCount(0);
    await page.getByLabel("Category", { exact: true }).selectOption({ label: "Electronics" });
    await page.getByLabel("Product title", { exact: true }).fill(title);
    await page.getByLabel("Description", { exact: true }).fill("Synthetic catalog listing for transaction validation only.");
    await step(page, "Photos & options"); await page.getByText("Variants, compliance and modifiers (optional)", { exact: true }).click();
    await page.getByRole("checkbox", { name: "Sell sizes, colours or other product options", exact: true }).check();
    await page.getByLabel("Variant name", { exact: true }).fill("Blue");
    await page.getByLabel("Option name", { exact: true }).fill("color");
    await page.getByLabel("Option value", { exact: true }).fill("blue");
    await page.getByText("Advanced modifier groups JSON", { exact: true }).click();
    await page.getByLabel("Modifier groups", { exact: true }).fill(JSON.stringify([{ name: modifierName, minimumSelections: 0, maximumSelections: 1, isRequired: false, options: [{ name: "Paper", priceDelta: "1.10", currency: "ZAR", displayOrder: 0 }] }]));
    const file = page.getByLabel("Upload product image", { exact: true });
    await file.setInputFiles({ name: "invalid.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
    await expect(page.getByRole("alert").filter({ hasText: "Choose a JPEG, PNG or WebP image." })).toBeVisible();
    const png = await sharp(deterministicProductPixels(400, 400), { raw: { width: 400, height: 400, channels: 3 } }).png().toBuffer();
    const uploadPromise = page.waitForResponse(response => new URL(response.url()).pathname === "/api/store/catalog/media/normalized" && response.request().method() === "POST");
    await file.setInputFiles({ name: "disposable-product.png", mimeType: "image/png", buffer: png });
    const uploaded = await uploadPromise; expect(uploaded.status(), await uploaded.text()).toBe(201);
    const asset = (await uploaded.json()).asset; expect(asset).toMatchObject({ status: "READY", width: 400, height: 400 });
    for (const key of ["storageKey", "storageProvider", "checksum", "createdByUserId", "updatedByUserId"]) expect(asset).not.toHaveProperty(key);
    await page.getByLabel("Alt text", { exact: true }).fill("Disposable synthetic product image");
    await expect(page.getByRole("radio", { name: "Primary image", exact: true })).toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);

    await step(page, "Offer & stock"); await page.getByLabel("Packaged length (cm)", { exact: true }).fill("20"); await page.getByLabel("Packaged width (cm)", { exact: true }).fill("15"); await page.getByLabel("Packaged height (cm)", { exact: true }).fill("5"); await page.getByLabel("Packaged weight (kg)", { exact: true }).fill("0.4"); await page.getByLabel("How is this product packed?", { exact: true }).fill("Disposable test unit in a protective box."); await page.getByLabel("Variant SKU", { exact: true }).fill(sku);
    const price = page.getByLabel("Variant selling price (ZAR)", { exact: true });
    await expect(price).toHaveCount(1); await expect(price).toBeVisible();
    expect(await price.evaluate(input => (input as HTMLInputElement).labels?.length)).toBe(1);
    await price.focus(); await price.pressSequentially("19.25");
    await page.getByLabel("Variant opening stock", { exact: true }).fill("7");
    await page.getByLabel("Inventory location", { exact: true }).selectOption({ label: "Primary E2E Warehouse" });
    await step(page, "Review & save"); await expect(page.getByRole("region", { name: "Exact draft preview" })).toContainText("19.25");
    const save = page.getByRole("button", { name: "Save product draft", exact: true });
    const path = (url: URL) => url.pathname === "/api/store/catalog/listing-drafts"; let attempts = 0; let command: Record<string, unknown> = {}; let saved: { publicReference: string; offers: { publicReference: string }[] };
    await page.route(path, async route => { attempts++; command = route.request().postDataJSON(); const response = await route.fetch(); expect(response.status()).toBe(201); saved = (await response.json()).product; await route.abort("failed"); });
    await save.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await expect(page.locator("#catalog-error-summary").getByRole("alert")).toContainText("The save could not be confirmed."); await expect(save).toBeEnabled(); expect(attempts).toBe(1);

    await page.unroute(path); const retryPromise = page.waitForResponse(response => new URL(response.url()).pathname === "/api/store/catalog/listing-drafts" && response.request().method() === "POST");
    await save.focus(); await save.press("Enter"); const retry = await retryPromise; expect(retry.status()).toBe(201); expect(retry.request().postDataJSON()).toEqual(command);
    const confirmed = (await retry.json()).product; expect(confirmed).toEqual(saved!);
    await expect(page.getByRole("heading", { name: "Listing draft saved", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);

    const packages = (await read(page, "/api/store/catalog/packaging")).declarations;
    expect(packages.find((entry: { offerReference: string }) => entry.offerReference === confirmed.offers[0].publicReference)).toMatchObject({ lengthCm: 20, widthCm: 15, heightCm: 5, weightKg: 0.4 });
    const canonical = (await read(page, "/api/store/catalog/products/" + confirmed.publicReference)).product;
    expect(JSON.stringify(canonical)).not.toContain('"storageKey"'); expect(JSON.stringify(canonical)).not.toContain('"storageProvider"');
    expect(canonical).toMatchObject({ title, status: "DRAFT", publicationStatus: "DRAFT", media: [{ altText: "Disposable synthetic product image", role: "PRIMARY" }] });
    expect(canonical.variants.map((row: { title: string }) => row.title).sort()).toEqual(["Blue"]);
    const offer = (await read(page, "/api/store/catalog/offers/" + confirmed.offers[0].publicReference)).offer;
    expect(offer).toMatchObject({ storeSku: sku, status: "DRAFT", inventoryItem: { levels: [{ onHand: 7, reserved: 0, available: 7 }], movements: [{ quantityDelta: 7, type: "INITIAL_STOCK" }] }, modifierGroups: [{ group: { name: modifierName, options: [{ priceDelta: "1.1" }] } }] });
    expect(Number(offer.priceVersions[0].amount).toFixed(2)).toBe("19.25"); expect(offer.priceVersions).toHaveLength(1);
    const products = (await read(page, "/api/store/catalog/products?search=" + encodeURIComponent(title))).products; expect(products).toHaveLength(1);
    const changed = await page.request.post("/api/store/catalog/listing-drafts", { headers: { Origin: process.env.PLAYWRIGHT_BASE_URL }, data: { ...command, variants: (command.variants as Record<string, unknown>[]).map(variant => ({ ...variant, openingStock: 9 })) } }); expect(changed.status()).toBe(409);
    await page.getByRole("link", { name: "View saved product", exact: true }).click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const editedTitle = title + " edited";
    await page.getByLabel("Product title", { exact: true }).fill(editedTitle);
    const submitProduct = page.getByRole("button", { name: "Submit product for review", exact: true });
    await expect(submitProduct).toBeDisabled();
    const saveProduct = page.getByRole("button", { name: "Save product changes", exact: true });
    const productPath = (url: URL) => url.pathname === "/api/store/catalog/products/" + confirmed.publicReference;
    let edits = 0; let editCommand: Record<string, unknown> = {};
    await page.route(productPath, async route => { if (route.request().method() !== "PATCH") return route.continue(); edits++; editCommand = route.request().postDataJSON(); const response = await route.fetch(); expect(response.status()).toBe(200); await route.abort("failed"); });
    await saveProduct.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await expect(page.locator("#catalog-product-action-errors")).toContainText("The product result could not be confirmed.");
    await expect(saveProduct).toBeEnabled(); expect(edits).toBe(1);
    await page.unroute(productPath);
    const editRetry = page.waitForResponse(response => new URL(response.url()).pathname === "/api/store/catalog/products/" + confirmed.publicReference && response.request().method() === "PATCH");
    await saveProduct.focus(); await saveProduct.press("Enter"); const edited = await editRetry;
    expect(edited.status()).toBe(200); expect(edited.request().postDataJSON()).toEqual(editCommand);
    await expect(page.getByRole("heading", { name: editedTitle, exact: true })).toBeVisible();
    await expect(submitProduct).toBeEnabled();
    const updated = (await read(page, "/api/store/catalog/products/" + confirmed.publicReference)).product;
    expect(updated).toMatchObject({ title: editedTitle, version: canonical.version + 1, status: "DRAFT", publicationStatus: "DRAFT" });
    expect((await page.request.patch("/api/store/catalog/products/" + confirmed.publicReference, { headers: { Origin: process.env.PLAYWRIGHT_BASE_URL }, data: { ...editCommand, title: "Changed operation facts" } })).status()).toBe(409);
    const submitPath = (url: URL) => url.pathname === "/api/store/catalog/products/" + confirmed.publicReference + "/submit"; let submissions = 0; let submissionCommand: Record<string, unknown> = {};
    await page.route(submitPath, async route => { submissions++; submissionCommand = route.request().postDataJSON(); const response = await route.fetch(); expect(response.status()).toBe(200); await route.abort("failed"); });
    await submitProduct.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await expect(page.locator("#catalog-product-action-errors")).toContainText("The product result could not be confirmed.");
    await expect(submitProduct).toBeEnabled(); expect(submissions).toBe(1);
    await page.unroute(submitPath);
    const submitRetry = page.waitForResponse(response => new URL(response.url()).pathname === "/api/store/catalog/products/" + confirmed.publicReference + "/submit" && response.request().method() === "POST");
    await submitProduct.focus(); await submitProduct.press("Enter"); const submitted = await submitRetry;
    expect(submitted.status()).toBe(200); expect(submitted.request().postDataJSON()).toEqual(submissionCommand);
    await expect(submitProduct).toHaveCount(0);
    const reviewed = (await read(page, "/api/store/catalog/products/" + confirmed.publicReference)).product;
    expect(reviewed).toMatchObject({ title: editedTitle, version: updated.version + 1, status: "SUBMITTED", publicationStatus: "DRAFT" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);
    await page.goto("/store/catalog/offers/" + confirmed.offers[0].publicReference); await expect(page.getByRole("heading", { name: sku, exact: true })).toBeVisible();
    await expect(page.getByText("ZAR 19.25", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);

    await page.goto("/store/catalog/products/new");
    await step(page, "Product details"); await expect(page.getByLabel("Product title", { exact: true })).toHaveValue("");
    // Duplicate searching requires a product type from the chosen category.
    // This is a new draft, so the prior product's category must not leak into it.
    await page.getByLabel("Category", { exact: true }).selectOption({ label: "Electronics" });
    await step(page, "Photos & options"); await page.getByText("Variants, compliance and modifiers (optional)", { exact: true }).click();
    await page.getByText("Advanced modifier groups JSON", { exact: true }).click();
    await expect(page.getByLabel("Modifier groups", { exact: true })).toHaveValue("");
    await step(page, "Product details"); await expect(page.getByLabel("Product type", { exact: true })).toHaveCount(0);
    await page.getByText("Check for an existing product (optional)", { exact: true }).click();
    await page.getByLabel("Find an existing product", { exact: true }).fill(editedTitle);
    await page.getByRole("button", { name: "Search matching products", exact: true }).click();
    await expect(page.getByRole("region", { name: "Duplicate suggestions" })).toContainText(confirmed.publicReference);
    const otherStore = "e2e-other-store@ktcouriers.local"; await login(page, otherStore);
    expect((await page.request.get("/api/store/catalog/products/" + confirmed.publicReference)).status()).toBe(404);
    expect((await page.request.get("/api/store/catalog/offers/" + confirmed.offers[0].publicReference)).status()).toBe(404);
    const suggestions = await read(page, "/api/store/catalog/products/duplicate-search?" + new URLSearchParams({ title: editedTitle, productTypeCode: "smartphone" })); expect(suggestions.candidates).toEqual([]);
    const foreign = await page.request.post("/api/store/catalog/listing-drafts", { headers: { Origin: process.env.PLAYWRIGHT_BASE_URL }, data: { ...command, operationId: randomUUID(), variants: (command.variants as Record<string, unknown>[]).map(variant => ({ ...variant, openingStock: 0, inventoryLocationPublicReference: undefined })), inventoryLocationPublicReference: undefined } }); expect(foreign.status()).toBe(403);
    await login(page, "e2e-catalog-denied@ktcouriers.local");
    expect((await read(page, "/api/store/catalog/products")).products).toEqual([]);
    expect((await page.request.post("/api/store/catalog/listing-drafts", { headers: { Origin: process.env.PLAYWRIGHT_BASE_URL }, data: command })).status()).toBe(403);
    expect((await read(page, "/api/store/catalog/products")).products).toEqual([]);
    for (const email of ["customer@ktcouriers.local", "e2e-withdrawal-driver-1440@ktcouriers.local", "e2e-ledger-denied@ktcouriers.local"]) { await login(page, email); expect((await page.request.post("/api/store/catalog/listing-drafts", { data: command })).status()).toBe(403); }
    await page.context().clearCookies(); expect((await page.request.post("/api/store/catalog/listing-drafts", { data: command })).status()).toBe(401);
  });
}
