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
