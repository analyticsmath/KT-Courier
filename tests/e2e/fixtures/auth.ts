import { expect, type Page } from "@playwright/test";

const demoPassword = "ChangeMe123!";

export async function login(page: Page, email: string, options?: { preserveGuestCart: boolean }) {
  const guestCookies = options?.preserveGuestCart ? (await page.context().cookies()).filter(cookie => cookie.name === "kt_marketplace_cart") : [];
  await page.context().clearCookies();
  if (guestCookies.length) await page.context().addCookies(guestCookies);
  await page.goto("/login");
  // Session setup is an HTTP fixture, not a test of the login page's fetch
  // implementation. Use the browser context's shared cookie jar and explicitly
  // preserve the server's origin check. Never retry a login mutation or hide
  // an HTTP authentication failure behind a test-only session.
  const origin = new URL(page.url()).origin;
  const response = await page.request.post("/api/auth/login", {
    headers: { Origin: origin, "Content-Type": "application/json" },
    data: {
      email,
      password: demoPassword,
      ...(options?.preserveGuestCart ? { preserveGuestCart: true } : {}),
    },
    maxRedirects: 0,
  });
  expect(response.status(), `API Login failed for ${email}`).toBe(200);
  const data = await response.json();
  await page.goto(data.redirect ?? "/account");
}

export async function logout(page: Page) {
  await page.context().clearCookies();
}
