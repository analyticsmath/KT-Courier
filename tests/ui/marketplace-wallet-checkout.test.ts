// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CheckoutExperience } from "@/components/public-v2/commerce/CheckoutExperience";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("ref=checkout_wallet") }));
vi.mock("next/link", async () => {
  const React = await import("react");
  return { default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => React.createElement("a", { href, ...props }, children) };
});
vi.mock("@/components/maps/AddressAutocomplete", () => ({ AddressAutocomplete: () => null }));
vi.mock("@/components/public-v2/commerce/GuestCheckoutEmailUpdates", () => ({ GuestCheckoutEmailUpdates: () => null }));

const checkout = {
  paymentWindow: { availableUntil: "2031-11-01T10:10:10Z", remainingMs: 900_000, canCancel: false },
  reference: "checkout_wallet", status: "RESERVED", currency: "ZAR", version: 4,
  totals: { merchandiseSubtotal:"35.00", modifierSubtotal:"0.00", deliveryFeeTotal:"15.00", grandTotal:"50.00", digitalRequired:"50.00", cashRequired:"0.00" },
  storeGroups: [],
};
const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
let host: HTMLDivElement, root: Root;
const fetchMock = vi.fn();
async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find(el => el.textContent?.includes(label));
  expect(button).toBeTruthy();
  await act(async () => { button!.click(); await new Promise(resolve => setTimeout(resolve,0)); });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch",fetchMock);
  vi.stubGlobal("crypto", { randomUUID: () => "operation-1", subtle: { digest: async () => new ArrayBuffer(32) } });
  fetchMock.mockReset();
  host=document.createElement("div"); document.body.append(host); root=createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("uses the signed-in buyer's wallet and confirms completion only after reading the owned order", async () => {
  let prepared = false;
  fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.endsWith("/delivery-services")) return reply({services:[]});
    if (url === "/api/customer-wallet") return reply({wallet:{availableBalance:"50.00",currency:"ZAR"}});
    if (url.endsWith("/prepare-payment")) {
      expect(JSON.parse(String(options?.body))).toMatchObject({walletAmount:"50.00",checkoutVersion:4,channel:"CARD"});
      prepared = true; return reply({walletSettled:true,providerAction:null});
    }
    return reply({checkout:{...checkout,status: prepared ? "COMPLETED" : "RESERVED"},account:{name:"Buyer",email:"buyer@example.test"},savedAddresses:[]});
  });
  await act(async () => { root.render(React.createElement(CheckoutExperience)); await new Promise(resolve=>setTimeout(resolve,0)); });
  expect(host.textContent).toContain("Use wallet balance");
  await click("Use maximum");
  expect(host.textContent).toContain("No Paystack redirect");
  await click("from wallet");
  expect(prepared).toBe(true);
  expect(host.textContent).toContain("Your order is confirmed");
});
it("does not expose or fetch a wallet for guest checkouts", async () => {
  fetchMock.mockImplementation(async (url:string) => url.endsWith("/delivery-services") ? reply({services:[]}) : reply({checkout}));
  await act(async () => { root.render(React.createElement(CheckoutExperience)); await new Promise(resolve=>setTimeout(resolve,0)); });
  expect(host.textContent).not.toContain("Use wallet balance");
  expect(fetchMock.mock.calls.some(([url])=>url==="/api/customer-wallet")).toBe(false);
});

it("invalidates a stale wallet balance immediately on payment recovery and clears the selection if the refreshed balance is exhausted", async () => {
  let walletReads = 0;
  let resolveBalance!: (value: ReturnType<typeof reply>) => void;
  const refreshed = new Promise<ReturnType<typeof reply>>(resolve => { resolveBalance = resolve; });
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith("/delivery-services")) return reply({services:[]});
    if (url === "/api/customer-wallet") {
      walletReads++;
      return walletReads === 1 ? reply({wallet:{availableBalance:"50.00",currency:"ZAR"}}) : refreshed;
    }
    if (url.endsWith("/prepare-payment")) return reply({walletSettled:true,providerAction:null});
    return reply({checkout,account:{name:"Buyer",email:"buyer@example.test"},savedAddresses:[]});
  });
  await act(async () => { root.render(React.createElement(CheckoutExperience)); await new Promise(resolve=>setTimeout(resolve,0)); });
  await click("Use maximum");
  await click("from wallet");
  expect(walletReads).toBe(2);
  expect(host.textContent).not.toContain("Use wallet balance");
  const payButton = () => Array.from(host.querySelectorAll("button")).find(button => button.textContent?.includes("with Paystack"));
  expect(payButton()?.disabled).toBe(true);
  await act(async () => { resolveBalance(reply({wallet:{availableBalance:"0.00",currency:"ZAR"}})); await refreshed; });
  expect(host.textContent).toContain("No wallet contribution is available for this payment.");
  expect(payButton()?.disabled).toBe(false);
  expect(host.textContent).not.toContain("Your order is confirmed");
});

it("links the confirmed marketplace order to its tracking and POD page", async () => {
  fetchMock.mockImplementation(async () => reply({ checkout: { ...checkout, status: "COMPLETED", orderReference: "MO-54321" } }));
  await act(async () => { root.render(React.createElement(CheckoutExperience)); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(host.textContent).toContain("MO-54321");
  expect(host.querySelector('a[href="/order-confirmation/MO-54321"]')?.textContent).toContain("track delivery");
});

it("removes a hosted payment link when its window expires and cannot release an unresolved payment", async () => {
  vi.useFakeTimers();
  try {
    fetchMock.mockImplementation(async () => reply({ checkout: {
      ...checkout, status: "PAYMENT_PENDING", paymentWindow: { ...checkout.paymentWindow, remainingMs: 550 },
    } }));
    await act(async () => root.render(React.createElement(CheckoutExperience)));
    expect(host.textContent).toContain("Resume existing payment");
    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    expect(host.textContent).not.toContain("Resume existing payment");
    expect(host.textContent).toContain("Check payment status");
    expect(host.textContent).not.toContain("Release expired reservation");
    expect(fetchMock.mock.calls.some(([url]) => /prepare-payment|cancel/.test(url))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("releases a confirmed expired unpaid reservation once and waits for the owner read before offering the cart", async () => {
  let released = false;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/cancel")) {
      expect(init?.method).toBe("POST");
      released = true;
      return reply({ released: true, status: "RELEASED" });
    }
    return reply({ checkout: { ...checkout, status: released ? "CANCELLED" : "RESERVED",
      paymentWindow: { availableUntil: null, remainingMs: 0, canCancel: !released } } });
  });
  await act(async () => root.render(React.createElement(CheckoutExperience)));
  expect(host.textContent).not.toContain("with Paystack");
  await click("Release expired reservation");
  expect(host.textContent).toContain("This checkout ended");
  expect(host.querySelector('a[href="/cart"]')).toBeTruthy();
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/cancel"))).toHaveLength(1);
});

it("never offers a second order if a payment won the release race", async () => {
  let attempted = false;
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith("/cancel")) { attempted = true; return { ok: false }; }
    return reply({ checkout: { ...checkout, status: attempted ? "PAYMENT_PENDING" : "RESERVED",
      paymentWindow: { availableUntil: null, remainingMs: 0, canCancel: !attempted } } });
  });
  await act(async () => root.render(React.createElement(CheckoutExperience)));
  await click("Release expired reservation");
  expect(host.textContent).toContain("Check payment status");
  expect(host.textContent).not.toContain("This checkout ended");
  expect(host.textContent).not.toContain("Release expired reservation");
  expect(host.textContent).not.toContain("Resume existing payment");
});
