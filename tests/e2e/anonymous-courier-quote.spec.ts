import { expect, test } from "@playwright/test";
import { prisma } from "@/lib/db/prisma";
import { assertDisposablePaystackAcceptance } from "@/lib/testing/disposable-paystack-policy";
test("public quotation explains missing approved parcel profiles instead of showing an empty picker", async ({ page }) => {
  await page.route("**/api/public/parcel-profiles", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
  await page.goto("/quote");
  const selector = page.getByLabel("Parcel size", { exact: true });
  await expect(selector).toBeDisabled();
  await expect(selector).toContainText("No approved parcel sizes available");
  await expect(page.getByRole("status").filter({ hasText: "An administrator must activate" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Calculate delivery price" })).toBeDisabled();
  await page.getByRole("button", { name: "Refresh delivery options" }).click();
  await expect(selector).toBeDisabled();
  await expect(page.getByRole("status").filter({ hasText: "An administrator must activate" })).toBeVisible();
});

for (const width of [1440, 390]) test(`anonymous canonical courier quote, private ownership and signed-in booking at ${width}px`, async ({ page, browser }, info) => {
  assertDisposablePaystackAcceptance(); await page.context().clearCookies(); await page.setViewportSize({ width, height: 900 }); await page.goto("/quote");
  const pickup = page.getByRole("group", { name: "Collection address", exact: true }), dropoff = page.getByRole("group", { name: "Delivery address", exact: true });
  for (const [group, street] of [[pickup, "10 E2E Pickup Road"], [dropoff, "45 Commission St"]] as const) {
    await expect(group).toContainText("Map suggestions are unavailable"); await group.getByLabel("Street address", { exact: true }).fill(street); await group.getByLabel("City", { exact: true }).fill("Johannesburg"); await group.getByLabel("Postal code", { exact: true }).fill("2001"); await group.getByLabel("Province", { exact: true }).selectOption("Gauteng");
  }
  await page.getByLabel("Weight (kg)", { exact: true }).fill("1");
  await expect(page.getByRole("button", { name: "Calculate delivery price", exact: true })).toBeEnabled();
  const calculated = page.waitForResponse(response => response.url().endsWith("/api/public/delivery-quotes") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Calculate delivery price", exact: true }).focus(); await page.keyboard.press("Enter");
  const response = await calculated; expect(response.status(), await response.text()).toBe(201); const dto = await response.json();
  const before = await prisma.pricingQuote.findUniqueOrThrow({ where: { id: dto.id } });
  expect(before.calculationVersion).toBe("client-delivery-v1"); expect(before.status).toBe("ACTIVE"); expect(before.ownerId).toMatch(/^guest:[a-f0-9]{64}$/); expect(before.total.toFixed(2)).toBe(dto.total); expect(before.subtotal.add(before.taxAmount).equals(before.total)).toBe(true); expect(before.total.greaterThan(0)).toBe(true);
  expect(JSON.stringify(dto)).not.toContain(before.ownerId); expect(await prisma.order.count({ where: { pricingQuoteId: dto.id } })).toBe(0);
  await expect(page.getByRole("link", { name: "Sign in to book", exact: true })).toBeVisible();
  const ownedCookie = (await page.context().cookies()).find(cookie => cookie.name === "kt_public_quote")!; expect(ownedCookie.httpOnly).toBe(true); expect(ownedCookie.sameSite).toBe("Lax");
  const foreign = await browser.newContext({ baseURL: process.env.E2E_BASE_URL });
  try { const other = await foreign.newPage(); expect((await other.request.get(`/api/public/delivery-quotes/${dto.id}`)).status()).toBe(404); } finally { await foreign.close(); }
  const endpoint = `/api/public/delivery-quotes/${dto.id}/book`;
  expect((await page.request.post(endpoint, { headers: { origin: process.env.E2E_BASE_URL! }, data: {} })).status()).toBe(401); expect(await prisma.pricingQuote.findUnique({ where: { id: dto.id } })).toEqual(before);
  await info.attach(`anonymous-quote-${width}`, { body: await page.screenshot({ fullPage: true, path: info.outputPath(`anonymous-quote-${width}.png`) }), contentType: "image/png" });
  // Exercise the real sign-in return path: the role-switching test helper
  // clears cookies and would destroy this guest's private quote capability.
  await page.getByRole("link", { name: "Sign in to book", exact: true }).click();
  await page.getByLabel(/^Email address(?:\s*\*)?$/).fill("customer@ktcouriers.local");
  await page.getByLabel(/^Password(?:\s*\*)?$/).fill("ChangeMe123!");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/quote/book\\?reference=${dto.id}$`));
  await expect(page.getByRole("heading", { name: "Complete your delivery" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Collection address" })).toHaveCount(0);
  const paymentMethodsPath = `**/api/public/delivery-quotes/${dto.id}/payment-methods`;
  await page.route(paymentMethodsPath, async route => {
    await route.fulfill({ json: {
      methods: [{ mode: "DIGITAL_ONLY", digitalRequired: dto.total, cashRequired: "0.00" }],
      card: { eligible: false },
      cod: { eligible: false, reasonCode: "NOT_ENABLED" },
      commerceActivation: { publicCheckoutExposed: false, customerCheckoutAllowed: false },
    } });
  });
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "Online booking is paused" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Book and continue to payment" })).toHaveCount(0);
  expect(await prisma.order.count({ where: { pricingQuoteId: dto.id } })).toBe(0);
  await page.unroute(paymentMethodsPath);
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await expect(page.getByLabel("Sender name", { exact: true })).toBeVisible();
  expect((await page.context().cookies()).find(cookie => cookie.name === "kt_public_quote")?.value).toBe(ownedCookie.value);
  // The signed-in booking renders online payment and 50/50 deposit + cash; an unapproved
  // 50/50 cash method remains visible and disabled instead of disappearing or being accepted.
  const onlineChoice = page.getByRole("radio", { name: /^Pay in full online\b/i });
  const depositChoice = page.getByRole("radio", { name: /^50% online deposit \+ 50% cash on delivery\b/i });
  await expect(onlineChoice).toBeChecked();
  await expect(onlineChoice).toHaveValue("DIGITAL_ONLY");
  await expect(depositChoice).toBeDisabled();
  await expect(page.getByRole("status").filter({ hasText: /Cash on delivery is not currently enabled/i })).toBeVisible();
  const retiredFullCash = await page.request.post(endpoint, { headers: { origin: process.env.E2E_BASE_URL! }, data: { pickupContactName: "Disposable sender", pickupContactPhone: "+27820000000", pickupContactEmail: `sender-${width}@ktcouriers.local`, recipientName: "Disposable recipient", recipientPhone: "+27820000001", recipientEmail: `recipient-${width}@ktcouriers.local`, paymentMethod: "FULL_COD" } });
  expect(retiredFullCash.status(), await retiredFullCash.text()).toBe(422);
  const forbiddenCash = await page.request.post(endpoint, { headers: { origin: process.env.E2E_BASE_URL! }, data: { pickupContactName: "Disposable sender", pickupContactPhone: "+27820000000", pickupContactEmail: `sender-${width}@ktcouriers.local`, recipientName: "Disposable recipient", recipientPhone: "+27820000001", recipientEmail: `recipient-${width}@ktcouriers.local`, paymentMethod: "DEPOSIT_PLUS_COD" } });
  expect(forbiddenCash.status(), await forbiddenCash.text()).toBe(422);
  expect(await forbiddenCash.json()).toMatchObject({ code: "PAYMENT_POLICY_NOT_CONFIGURED" });
  expect(await prisma.pricingQuote.findUnique({ where: { id: dto.id } })).toEqual(before);
  expect(await prisma.order.count({ where: { pricingQuoteId: dto.id } })).toBe(0);
  for (const [label, value] of [["Sender name", "Disposable sender"], ["Sender phone", "+27820000000"], ["Sender email for pickup code", `sender-${width}@ktcouriers.local`], ["Recipient name", "Disposable recipient"], ["Recipient email for delivery code", `recipient-${width}@ktcouriers.local`], ["Recipient phone", "+27820000001"]]) await page.getByLabel(label, { exact: true }).fill(value);
  // A DIGITAL_ONLY parcel must take the customer to the payment screen.
  // The explicit CTA also prevents cash users from mistaking booking for payment.
  const booked = page.waitForResponse(result => result.url().endsWith(endpoint));
  await page.getByRole("button", { name: "Book and continue to payment", exact: true }).click();
  const created = await booked; expect(created.status(), await created.text()).toBe(201); const result = await created.json();
  // A successful online booking must continue into the authenticated payment
  // journey; it is not yet a paid or dispatch-ready parcel.
  await expect(page).toHaveURL(new RegExp(`/orders/${encodeURIComponent(result.orderNumber)}/payment$`));
  const order = await prisma.order.findUniqueOrThrow({ where: { id: result.id } });
  expect(order.pricingQuoteId).toBe(dto.id); expect(order.status).toBe("PENDING");
  expect(order.recipientEmail).toBe(`recipient-${width}@ktcouriers.local`);
  expect((order.pricingSnapshot as { senderContact?: { email?: string } } | null)?.senderContact?.email).toBe(`sender-${width}@ktcouriers.local`); expect(order.customerId).toBe((await prisma.user.findUniqueOrThrow({ where: { email: "customer@ktcouriers.local" } })).id);
  const consumed = await prisma.pricingQuote.findUniqueOrThrow({ where: { id: dto.id } }); expect(consumed.status).toBe("USED"); expect(consumed.total.equals(before.total)).toBe(true);
  expect(await prisma.order.count({ where: { pricingQuoteId: dto.id } })).toBe(1); expect(await prisma.payment.count({ where: { orderId: result.id, status: "SUCCEEDED" } })).toBe(0);
  // An identical retry after a lost booking response returns the same committed
  // order. It must not create a second parcel, financial obligation or payment.
  const replay = await page.request.post(endpoint, { headers: { origin: process.env.E2E_BASE_URL! }, data: created.request().postDataJSON() });
  expect(replay.status(), await replay.text()).toBe(200);
  const replayOrder = await replay.json();
  expect(replayOrder.id).toBe(result.id);
  expect(replayOrder.orderNumber).toBe(result.orderNumber);
  expect(await prisma.order.count({ where: { pricingQuoteId: dto.id } })).toBe(1);
  expect(await prisma.payment.count({ where: { orderId: result.id, status: "SUCCEEDED" } })).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});