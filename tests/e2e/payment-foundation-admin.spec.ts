import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { formatZarLedgerAmount } from "@/lib/ledger/format";
import { login, logout } from "./fixtures/auth";

const prisma = new PrismaClient();
const FIXTURE_TOKEN = "pay_e2e_payment_admin_v2";
const paymentKey = (suffix: string) => "phase11:e2e:payment-admin:v2:" + suffix;
const orderNumber = (suffix: string) => "KT-PAY-ADMIN-E2E-V2-" + suffix;

async function fixturePaymentsInDisplayOrder() {
  return prisma.payment.findMany({
    where: { publicReference: { contains: FIXTURE_TOKEN } },
    select: { publicReference: true, amount: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}

test.beforeAll(async () => {
  const [customer, baseOrder, permission] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { email: "customer@ktcouriers.local" } }),
    prisma.order.findFirstOrThrow({ where: { customer: { email: "customer@ktcouriers.local" } }, orderBy: { createdAt: "asc" } }),
    prisma.permission.findUniqueOrThrow({ where: { key: "payments.read" } }),
  ]);
  const deniedAdmin = await prisma.user.upsert({
    where: { email: "e2e-payments-denied@ktcouriers.local" },
    update: { role: "ADMIN", status: "ACTIVE" },
    create: { email: "e2e-payments-denied@ktcouriers.local", passwordHash: await bcrypt.hash("ChangeMe123!", 10), name: "E2E payment denied", role: "ADMIN", status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  await prisma.userPermission.upsert({
    where: { userId_permissionId: { userId: deniedAdmin.id, permissionId: permission.id } },
    update: { effect: "DENY", reason: "Phase 11 E2E fixture" },
    create: { userId: deniedAdmin.id, permissionId: permission.id, effect: "DENY", reason: "Phase 11 E2E fixture" },
  });

  for (let index = 0; index < 21; index += 1) {
    const suffix = String(index).padStart(2, "0");
    const order = await prisma.order.upsert({
      where: { orderNumber: orderNumber(suffix) },
      update: {},
      create: { orderNumber: orderNumber(suffix), source: "CUSTOMER", status: "PENDING", deliveryType: baseOrder.deliveryType, currency: "ZAR", customerId: customer.id, priceEstimate: baseOrder.priceEstimate ?? "1.00" },
    });
    const paystack = index === 0;
    const payment = await prisma.payment.upsert({
      where: { creationIdempotencyKey: paymentKey(suffix) },
      update: {},
      create: {
        publicReference: FIXTURE_TOKEN + "_" + suffix,
        userId: customer.id,
        orderId: order.id,
        provider: paystack ? "PAYSTACK" : null,
        purpose: "ORDER",
        status: paystack ? "REQUIRES_ACTION" : "CREATED",
        amount: order.priceEstimate ?? "1.00",
        currency: "ZAR",
        creationIdempotencyKey: paymentKey(suffix),
        creationRequestHash: createHash("sha256").update("payment-admin:" + suffix).digest("hex"),
        isQaAcceptance: false,
        version: paystack ? 2 : 0,
        latestAttemptNumber: paystack ? 1 : 0,
      },
    });

    if (paystack) {
      await prisma.paymentAttempt.upsert({
        where: { idempotencyKey: paymentKey("attempt:" + suffix) },
        update: {},
        create: {
          paymentId: payment.id,
          publicReference: "pat_e2e_payment_admin_v2_" + suffix,
          attemptNumber: 1,
          provider: "PAYSTACK",
          idempotencyKey: paymentKey("attempt:" + suffix),
          requestHash: createHash("sha256").update("payment-admin-attempt:" + suffix).digest("hex"),
          merchantReference: "kt:payment:" + payment.publicReference + ":attempt:1",
          providerReference: "ref_e2e_paystack_payment_admin_v2_" + suffix,
          status: "REQUIRES_ACTION",
          amount: payment.amount,
          currency: "ZAR",
          redirectUrl: "https://checkout.paystack.com/test-e2e",
          providerEnvironment: "SANDBOX",
          providerProtocolVersion: "paystack-v1",
          configurationFingerprint: "paystack-v1:sandbox",
          providerCredentialVersion: "e2e-disposable-v1",
          checkoutActionType: "REDIRECT_GET",
          checkoutPreparedAt: new Date(),
          providerStatusCode: "ACTION_REQUIRED",
          requestSnapshot: { fixture: "payment-admin-e2e", privateMarker: "internal-payment-admin-snapshot-canary" },
          resultSnapshot: { status: "REQUIRES_ACTION" },
          startedAt: new Date(),
        },
      });
    }

    if (await prisma.paymentStatusHistory.count({ where: { paymentId: payment.id } }) === 0) {
      await prisma.paymentStatusHistory.createMany({
        data: paystack
          ? [
              { paymentId: payment.id, fromStatus: null, toStatus: "CREATED", reasonCode: "E2E_FIXTURE", actorType: "SYSTEM" },
              { paymentId: payment.id, fromStatus: "CREATED", toStatus: "PROVIDER_PENDING", reasonCode: "E2E_FIXTURE", actorType: "SYSTEM" },
              { paymentId: payment.id, fromStatus: "PROVIDER_PENDING", toStatus: "REQUIRES_ACTION", reasonCode: "E2E_FIXTURE", actorType: "PROVIDER" },
            ]
          : [{ paymentId: payment.id, fromStatus: null, toStatus: "CREATED", reasonCode: "E2E_FIXTURE", actorType: "SYSTEM" }],
      });
    }
  }
});

test.afterAll(async () => prisma.$disconnect());

test.describe("read-only payment foundation admin", () => {
  test("authorized admin filters Paystack and paginates an isolated 21-payment ZAR fixture", async ({ page }) => {
    const expected = await fixturePaymentsInDisplayOrder();
    expect(expected).toHaveLength(21);
    const admin = await prisma.payment.findUniqueOrThrow({ where: { creationIdempotencyKey: paymentKey("00") } });

    await login(page, "superadmin@ktcouriers.local");
    await page.goto("/admin/payments");
    await expect(page.getByRole("heading", { name: "Payments", exact: true })).toBeVisible();
    const table = page.getByRole("table", { name: "Payments" });
    await expect(table).toBeVisible();

    await page.getByLabel("Payment reference", { exact: true }).fill(FIXTURE_TOKEN);
    await page.getByLabel("Payment provider", { exact: true }).selectOption("PAYSTACK");
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    await expect(table.locator("tbody tr")).toHaveCount(1);
    const paystackRow = table.getByRole("row").filter({ hasText: admin.publicReference });
    await expect(paystackRow).toContainText("PAYSTACK");
    await expect(paystackRow).toContainText(formatZarLedgerAmount(admin.amount.toFixed(2)));
    await expect(paystackRow).toContainText("ZAR");

    await page.getByLabel("Payment provider", { exact: true }).selectOption("");
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    await expect(page.getByText("Page 1 of 2", { exact: true })).toBeVisible();
    const readVisibleReferences = async () => Promise.all(
      (await table.locator("tbody tr").all()).map((row) => row.locator("td").first().getByRole("link").innerText()),
    );
    await expect(table.locator("tbody tr")).toHaveCount(20);
    expect(await readVisibleReferences()).toEqual(expected.slice(0, 20).map((row) => row.publicReference));
    await page.getByRole("link", { name: "Next page", exact: true }).click();
    await expect(page.getByText("Page 2 of 2", { exact: true })).toBeVisible();
    await expect(table.locator("tbody tr")).toHaveCount(1);
    expect(await readVisibleReferences()).toEqual(expected.slice(20).map((row) => row.publicReference));
  });

  test("payment detail shows safe Paystack attempt and lifecycle evidence", async ({ page }) => {
    const payment = await prisma.payment.findUniqueOrThrow({ where: { creationIdempotencyKey: paymentKey("00") } });
    await login(page, "superadmin@ktcouriers.local");
    await page.goto("/admin/payments/" + payment.id);
    await expect(page.getByRole("heading", { name: "Payment details", exact: true })).toBeVisible();
    await expect(page.getByText(payment.publicReference, { exact: true })).toBeVisible();
    await expect(page.getByRole("table", { name: "Payment attempts" })).toContainText("PAYSTACK");
    await expect(page.getByRole("table", { name: "Payment attempts" })).toContainText("SANDBOX / REDIRECT GET");
    await expect(page.getByRole("table", { name: "Payment attempts" })).toContainText("ref_e2e_paystack_payment_admin_v2_00");
    const history = page.getByRole("table", { name: "Payment lifecycle history" });
    await expect(history).toContainText("PROVIDER PENDING");
    await expect(history).toContainText("REQUIRES ACTION");
    await expect(history).toContainText("E2E FIXTURE");
  });

  test("Payment Providers reports the isolated Paystack sandbox and supported redirect checkout", async ({ page }) => {
    await login(page, "superadmin@ktcouriers.local");
    await page.goto("/admin/payment-providers");
    await expect(page.getByRole("heading", { name: "Payment Providers", exact: true })).toBeVisible();
    const table = page.getByRole("table", { name: "Payment providers" });
    const providers = table.locator("tbody tr");
    await expect(providers).toHaveCount(1);
    const paystack = providers.filter({ hasText: "PAYSTACK" });
    await expect(paystack).toContainText("Active");
    await expect(paystack).toContainText("sandbox");
    await expect(paystack).toContainText("Redirect checkout: Supported");
    await expect(providers.filter({ hasText: "PAYFAST" })).toHaveCount(0);
  });

  test("payments API denies explicit DENY, non-admin role and anonymous access", async ({ page }) => {
    await login(page, "e2e-payments-denied@ktcouriers.local");
    const deniedResponse = await page.evaluate(async () => (await fetch("/api/admin/payments", { cache: "no-store" })).status);
    expect(deniedResponse).toBe(403);
    await page.goto("/admin/payments");
    await expect(page).not.toHaveURL(/\/admin\/payments/);
    await logout(page);

    await login(page, "customer@ktcouriers.local");
    const customerResponse = await page.evaluate(async () => (await fetch("/api/admin/payments", { cache: "no-store" })).status);
    expect(customerResponse).toBe(403);
    await page.goto("/admin/payments");
    await expect(page).not.toHaveURL(/\/admin\/payments/);
    await logout(page);

    const anonymousResponse = await page.evaluate(async () => (await fetch("/api/admin/payments", { cache: "no-store" })).status);
    expect(anonymousResponse).toBe(401);
  });

  test("payment inspection has no mutation controls, effects or provider-secret projections", async ({ page }) => {
    const payment = await prisma.payment.findUniqueOrThrow({ where: { creationIdempotencyKey: paymentKey("00") } });
    await login(page, "superadmin@ktcouriers.local");
    const mutationRequests: string[] = [];
    page.on("request", (request) => {
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) mutationRequests.push(request.method() + " " + request.url());
    });
    await page.goto("/admin/payments/" + payment.id);
    for (const label of ["Capture", "Retry", "Refund", "Cancel", "Mark success", "Edit amount", "Edit credentials"]) {
      await expect(page.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    }
    await expect.poll(() => mutationRequests).toEqual([]);
    const visibleText = await page.locator("body").innerText();
    for (const privateValue of [
      "internal-payment-admin-snapshot-canary",
      "e2e-disposable-v1",
      "sk_test_disposable_browser_no_provider",
    ]) expect(visibleText).not.toContain(privateValue);
  });
});
