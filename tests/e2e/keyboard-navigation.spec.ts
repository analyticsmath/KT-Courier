import { expect, test, type Locator, type Page } from "@playwright/test";
import { isDisposableBrowserTargetAllowed } from "../../lib/testing/safe-postgres-validator";
import { attachConsoleMonitor } from "./fixtures/console-monitor";
import { installOfflineStorefrontCategoryMediaFixture } from "./fixtures/offline-storefront-category-media";

/** Exercise native tab order, not locator.focus() (which can focus controls that
 * a keyboard customer cannot reach). A missing or unreachable control fails. */
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let count = 0; count <= 160; count++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target, "Control must be reachable through native keyboard tab order").toBeFocused();
}

test.describe("Keyboard-Only Execution Journey", () => {
  test("keyboard-only journey navigates shop, search, product, cart and checkout contact using Tab, Enter and Space", async ({ page, baseURL }) => {
    test.setTimeout(90_000); // This journey exercises five distinct page/route transitions.
    if (!isDisposableBrowserTargetAllowed(baseURL)) throw new Error("Run through the isolated disposable E2E runner with a matching loopback browser origin.");
    const monitor = attachConsoleMonitor(page);
    await installOfflineStorefrontCategoryMediaFixture(page);

    await page.goto("/shop", { waitUntil: "load" });
    await expect(page.getByRole("heading", { name: "Shop", exact: true })).toBeVisible();
    const search = page.locator("#storefront-content").getByRole("combobox", { name: "Search the marketplace", exact: true });
    await tabTo(page, search);
    await page.keyboard.type("smartphone");
    await expect(search).toHaveValue("smartphone");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/shop\/search\?q=smartphone(?:&|$)/, { timeout: 15_000 });

    const productLink = page.locator('#storefront-content a[href="/shop/products/e2e-smartphone-CP-E2ESMARTPHONE"]:visible').first();
    await tabTo(page, productLink);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "E2E Smartphone 64GB", exact: true })).toBeVisible({ timeout: 15_000 });
    const purchase = page.getByRole("region", { name: "Purchase product", exact: true });
    const variant = purchase.getByRole("link", { name: "Silver · 128GB", exact: true });
    await tabTo(page, variant);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/CV-E2E128GB$/, { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "E2E Smartphone 128GB", exact: true })).toBeVisible({ timeout: 15_000 });

    const increase = purchase.getByRole("button", { name: "Increase quantity", exact: true });
    await tabTo(page, increase);
    await page.keyboard.press("Space");
    await expect(purchase.getByRole("button", { name: "Decrease quantity", exact: true })).toBeEnabled();
    const add = purchase.getByRole("button", { name: "Add to cart", exact: true });
    await tabTo(page, add);
    await page.keyboard.press("Enter");
    const viewCart = purchase.getByRole("link", { name: "View cart", exact: true });
    await expect(viewCart).toBeVisible();
    const response = await page.request.get("/api/cart");
    expect(response.status()).toBe(200);
    expect((await response.json()).cart.storeGroups[0].lines[0]).toMatchObject({ variantReference: "CV-E2E128GB", quantity: 2, lineTotal: "4000.00" });
    await tabTo(page, viewCart);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/cart$/, { timeout: 15_000 });
    await expect(page.getByText("E2E Smartphone", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Variant: 128GB / Silver", { exact: true })).toBeVisible();
    const proceed = page.getByRole("button", { name: /Proceed to Checkout/i });
    await tabTo(page, proceed);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/checkout\?ref=/, { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "Your checkout.", exact: true })).toBeVisible({ timeout: 15_000 });

    const name = page.getByLabel("Recipient Full Name", { exact: true });
    await tabTo(page, name);
    await page.keyboard.type("Disposable Recipient");
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Email Address", { exact: true })).toBeFocused();
    await page.keyboard.type("keyboard-recipient@example.test");
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Phone Number (SA)", { exact: true })).toBeFocused();
    await page.keyboard.type("+27110001111");
    const continueButton = page.getByRole("button", { name: /Continue to Delivery Address/ });
    await tabTo(page, continueButton);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "2. Delivery address", exact: true })).toBeFocused();
    monitor.assertClean();
  });
});
