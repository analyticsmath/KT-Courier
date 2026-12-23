// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OrderShipmentDocumentsPanel } from "@/components/shipment-documents/OrderShipmentDocumentsPanel";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const request = vi.fn();
let host: HTMLDivElement;
let root: Root;
const doc = { eligible: false, issued: false, documentRef: null, issuedAtIso: null, revision: null, reasonUnavailable: null };
const grant = (id: string) => ({
  id, grantRef: "link-" + id, scope: "STATUS_ONLY" as const, active: true,
  issuedAtIso: new Date().toISOString(), issuedAtSast: "today",
  expiresAtIso: new Date(Date.now() + 60_000).toISOString(), expiresAtSast: "tomorrow", revokedAtIso: null,
});
const reply = (value: unknown) => ({ ok: true, json: async () => value });
async function show(overrides: Partial<React.ComponentProps<typeof OrderShipmentDocumentsPanel>> = {}) {
  await act(async () => root.render(React.createElement(OrderShipmentDocumentsPanel, {
    orderId: "order-a", orderNumber: "KT-1", viewerRole: "STORE", explicitStoreId: "shop-1", orderStatus: "IN_TRANSIT",
    availability: { hasActiveCompanyProfile: true, waybill: doc, pod: { ...doc, proofMethod: null } }, ...overrides,
  })));
}
async function click(text: string) {
  const button = [...host.querySelectorAll("button")].find(node => node.textContent === text);
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request.mockReset());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("removes one-time URLs after server revocation or an order change", async () => {
  const current = grant("grant-a");
  request.mockResolvedValue(reply({ grant: current, shareUrl: "https://example.test/track/share#token=demo" }));
  await show();
  await click("Create tracking link");
  expect(host.querySelector("input")?.value).toContain("token=demo");
  await show({ initialGrants: [{ ...current, active: false, revokedAtIso: new Date().toISOString() }] });
  expect(host.querySelector("input")).toBeNull();
  expect(host.textContent).toContain("Revoked / expired");
  await show({ orderId: "order-b" });
  expect(host.textContent).not.toContain("link-grant-a");
  expect(host.querySelector("input")).toBeNull();
});
it("loads older links using the same store and handles another viewer winning the revoke race", async () => {
  await show({ orderStatus: "CANCELLED", initialGrants: [{ ...grant("recent"), active: false }], hasOlderGrants: true });
  expect(host.textContent).not.toContain("Create tracking link");
  request.mockResolvedValueOnce(reply({ grants: [grant("older")], hasMore: false })).mockResolvedValueOnce(reply({ revoked: false }));
  await click("Show older tracking links");
  expect(request.mock.calls[0][0]).toBe("/api/orders/order-a/tracking-grants?beforeId=recent&storeId=shop-1");
  expect(host.textContent).toContain("link-older");
  await click("Revoke");
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ grantId: "older", storeId: "shop-1" });
  expect(host.textContent).toContain("no longer active");
  expect(host.textContent).not.toContain("Show older tracking links");
});
it("expires the visible link even without a server refresh", async () => {
  request.mockResolvedValue(reply({ grant: grant("short"), shareUrl: "https://example.test/track/share#token=short" }));
  await show();
  await click("Create tracking link");
  expect(host.querySelector("input")).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
  expect(host.querySelector("input")).toBeNull();
  expect(host.textContent).toContain("Revoked / expired");
});
