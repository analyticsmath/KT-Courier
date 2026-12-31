// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CheckoutExperience } from "@/components/public-v2/commerce/CheckoutExperience";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("ref=checkout_test") }));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => React.createElement("a", { href, ...props }, children) };
});
vi.mock("@/components/maps/AddressAutocomplete", () => ({ AddressAutocomplete: () => null }));

const checkout = {
  reference: "checkout_test", status: "CREATED", currency: "ZAR", version: 1,
  totals: { merchandiseSubtotal: "154.00", modifierSubtotal: "0.00", deliveryFeeTotal: "0.00", grandTotal: "154.00" },
  storeGroups: [{ storeReference: "store_ref_1", storeName: "Test Store", storeSlug: "test-store", status: "OPEN", fulfilmentMode: "COURIER_DELIVERY", lines: [{ productReference: "product_1", productTitle: "Test item", variantReference: "variant_1", variantTitle: null, offerReference: "offer_1", quantity: 1, baseUnitPrice: "154.00", modifierUnitTotal: "0.00", lineTotal: "154.00", modifiers: [] }] }],
};
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function submit(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("crypto", { randomUUID: () => "operation-1", subtle: { digest: async () => new ArrayBuffer(32) } });
  fetchMock.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each([
  { reason: undefined, details: "Delivery is not available at this address in the currently active service areas.", expectedLink: "/coverage-areas" },
  { reason: "STORE_PICKUP_INCOMPLETE", details: "This store has not configured a complete collection address.", expectedLink: "/shop/stores" },
  { reason: "STORE_PICKUP_UNVERIFIED", details: "This store's collection address could not be verified.", expectedLink: "/shop/stores" },
])("gives the correct recovery path for $reason", async ({ reason, details, expectedLink }) => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith("/contact-verification")) return reply(200, { required: false, verified: true });
    if (url.endsWith("/delivery-services")) return reply(200, { model: "MATRIX", services: [] });
    if (url.endsWith("/contact")) return reply(200, { checkout: { ...checkout, version: 2 } });
    if (url.endsWith("/delivery-address")) return reply(422, { code: "CHECKOUT_REVIEW_REQUIRED", error: details, reason });
    if (url === "/api/checkout/checkout_test") return reply(200, { checkout });
    throw new Error(`Unexpected checkout request: ${url}`);
  });

  await act(async () => root.render(React.createElement(CheckoutExperience)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => {
  setInputValue(host.querySelector<HTMLInputElement>("#contactName")!, "Test Customer");
  setInputValue(host.querySelector<HTMLInputElement>("#contactEmail")!, "customer@example.test");
  setInputValue(host.querySelector<HTMLInputElement>("#contactPhone")!, "0821234567");
  });
  await submit(host.querySelector<HTMLFormElement>('form[aria-labelledby="checkout-contact-heading"]')!);

  expect(host.querySelector<HTMLInputElement>("#addrLine1")).not.toBeNull();
  await act(async () => {
  setInputValue(host.querySelector<HTMLInputElement>("#addrLine1")!, "10 Main Road");
  setInputValue(host.querySelector<HTMLInputElement>("#addrCity")!, "Johannesburg");
  });
  await submit(host.querySelector<HTMLFormElement>('form[aria-labelledby="checkout-address-heading"]')!);

  const alert = host.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain(details);
  if (reason) {
    expect(alert.textContent).toContain("The store needs to correct its collection details.");
    expect(alert.textContent).not.toContain("Delivery availability must be confirmed");
  } else {
    expect(alert.textContent).toContain("Delivery availability must be confirmed for this address, active service, and route.");
  }
  expect([...alert.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toContain(expectedLink);
  expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toContain("/contact");
});

async function clickButton(name: string) {
  const button = Array.from(host.querySelectorAll("button")).find(node => node.textContent?.includes(name));
  expect(button).toBeTruthy();
  await act(async () => { button!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
}

async function checkoutThroughReview(scenario: "PRICE_INCREASE" | "LOST_RESPONSE" | "ANOTHER_TAB" | "OPTION_FAILURE" | "VERIFY_GUEST") {
  const contact = { recipientName: "Buyer", email: "buyer@example.test", phone: "0821234567" };
  const deliveryAddress = { line1: "1 Test Street", city: "Johannesburg", suburb: "Rosebank", province: "Gauteng", postalCode: "2196" };
  const totals = { ...checkout.totals, promotionDiscount: "50.00", deliveryFeeTotal: "10.00", grandTotal: "114.00" };
  let version = 1;
  const status = scenario === "PRICE_INCREASE" ? "CHANGES_REQUIRED" : "READY_FOR_REVIEW";
  let reservations = 0;
  let optionFailed = false;
  let quotes = 0;
  const saved = () => ({ ...checkout, contact, deliveryAddress, version, totals: scenario === "OPTION_FAILURE" && version < 4 ? checkout.totals : totals,
    changes: scenario === "PRICE_INCREASE" ? [{ type: "PRICE_INCREASE" }] : [],
    paymentWindow: { availableUntil: "2031-11-01T10:10:10Z", remainingMs: 900_000, canCancel: false },
    reviewVersion: version >= 5 ? 2 : 1, status: version > 6 ? "RESERVED" : version >= 5 ? status : "VALIDATING" });
  let verified = scenario !== "VERIFY_GUEST";
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/contact-verification")) {
      if (init?.method === "POST") return reply(200, { verificationReference: "challenge", verified: false });
      if (init?.method === "PUT") verified = true;
      return reply(200, { required: scenario === "VERIFY_GUEST", verified });
    }
    if (url.endsWith("/delivery-services")) return reply(200, { model: "MATRIX", services: [] });
    if (scenario === "OPTION_FAILURE" && url.endsWith("/delivery-options") && !optionFailed) {
      optionFailed = true;
      return reply(503, { error: "Delivery temporarily unavailable" });
    }
    if (url.endsWith("/contact") || url.endsWith("/delivery-address") || url.endsWith("/delivery-options")) {
      version++; return reply(200, { checkout: saved() });
    }
    if (url.endsWith("/delivery-quotes")) return reply(200, { quotes: [{ storeReference: "store_ref_1", fee: ++quotes === 1 ? "15.00" : "17.00", currency: "ZAR", publicReference: "q" }] });
    if (url.endsWith("/review")) {
      version++;
      return reply(200, { status, reviewVersion: 2, grandTotal: totals.grandTotal, commercialFingerprint: "fingerprint",
        legalEvidence: { termsVersion: "t1", privacyVersion: "p1", refundPolicyReferences: ["r1"] } });
    }
    if (url.endsWith("/acknowledge")) return reply(200, { checkoutVersion: ++version });
    if (url.endsWith("/reserve")) { reservations++; version++; throw new Error("Lost response"); }
    if (url === "/api/checkout/checkout_test") {
      if (version === 5 && scenario === "ANOTHER_TAB") return reply(200, { checkout: { ...saved(), version: 6, reviewVersion: 3 } });
      return reply(200, { checkout: saved() });
    }
    throw new Error("Unexpected request");
  });
  await act(async () => { root.render(React.createElement(CheckoutExperience)); await new Promise(resolve => setTimeout(resolve, 0)); });
  await submit(host.querySelector<HTMLFormElement>('form[aria-labelledby="checkout-contact-heading"]')!);
  await submit(host.querySelector<HTMLFormElement>('form[aria-labelledby="checkout-address-heading"]')!);
  await clickButton("Review order");
  return () => reservations;
}

it("shows a blocking price change with itemized totals and requires re-review", async () => {
  await checkoutThroughReview("PRICE_INCREASE");
  expect(host.textContent).toContain("An item price increased");
  expect(host.textContent).toContain("1 × Test item");
  expect(host.textContent).toContain("Promotion discount");
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true);
  await clickButton("review the order again");
  expect(host.textContent).toContain("Review order →");
});

it("rejects a different tab's newer review even at the same price", async () => {
  await checkoutThroughReview("ANOTHER_TAB");
  expect(host.textContent).toContain("Refresh saved checkout");
  expect(host.textContent).not.toContain("Continue to payment");
});

it("recovers a committed reservation from the owner read after a lost response without repeating consent or reservation", async () => {
  const reservations = await checkoutThroughReview("LOST_RESPONSE");
  await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
  await clickButton("Continue to payment");
  expect(host.textContent).toContain("Refresh saved checkout");
  expect(host.textContent).not.toContain("with Paystack →");
  await clickButton("Refresh saved checkout");
  expect(host.textContent).toContain("with Paystack →");
  expect(host.querySelector('[aria-label="Edit contact"]')).toBeNull();
  expect(reservations()).toBe(1);
});

it("re-quotes the saved address after a failed selection and allows review without repeating contact", async () => {
  await checkoutThroughReview("OPTION_FAILURE");
  expect(host.textContent).toContain("Delivery temporarily unavailable");
  await clickButton("Refresh saved checkout");
  expect(host.textContent).not.toContain("Pending address");
  expect(host.textContent).toMatch(/17[,.]00/);
  expect(host.textContent).toMatch(/171[,.]00/);
  await clickButton("Review order");
  expect(host.textContent).toContain("Continue to payment");
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/contact"))).toHaveLength(1);
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/delivery-quotes"))).toHaveLength(2);
});

it("keeps the review and delivery fee while a guest verifies before consent and inventory reservation", async () => {
  const reservations = await checkoutThroughReview("VERIFY_GUEST");
  const terms = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
    .find(box => box.closest("label")?.textContent?.includes("I accept"))!;
  await act(async () => { terms.click(); });
  await clickButton("Continue to payment");
  expect(document.activeElement?.id).toBe("guest-verification");
  expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/acknowledge"))).toBe(false);
  expect(reservations()).toBe(0);
  await clickButton("Send verification code");
  const code = host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
  await act(async () => { setInputValue(code, "123456"); });
  await submit(code.form!);
  expect(host.textContent).toContain("Email verified.");
  expect(host.textContent).not.toContain("Your review will stay open");
  expect(terms.checked).toBe(true);
  expect(host.querySelector('aside[aria-label="Order summary"]')?.textContent).toMatch(/10[,.]00/);
  await clickButton("Continue to payment");
  expect(reservations()).toBe(1);
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/review"))).toHaveLength(1);
});
