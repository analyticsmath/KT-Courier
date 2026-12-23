import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

/** Keep a newly registered seller's credentials in this test's closure.
 * Re-authenticate over the real HTTP endpoint after each actor change. */
export function disposableVendor(email: string) {
  const password = randomUUID();
  return {
    password,
    async login(page: Page) {
      await page.context().clearCookies();
      await page.goto("/login");
      const origin = new URL(page.url()).origin;
      const response = await page.request.post("/api/auth/login", {
        headers: { Origin: origin },
        data: { email, password },
        maxRedirects: 0,
      });
      expect(response.status()).toBe(200);
      await page.goto((await response.json()).redirect ?? "/account");
    },
  };
}
