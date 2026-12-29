// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { CustomerCheckoutControls } from "@/components/admin/CustomerCheckoutControls";
import type { CheckoutPanel } from "@/lib/production-readiness/checkout-control.server";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const api = vi.fn();
let root: Root;
let host: HTMLDivElement;
const initial: CheckoutPanel = {
  personalCod: null, parcelContentsReady: true, canEnableDigital: true, shopIncluded: true, parcelOpen: false, shopOpen: false,
  version: 3, scopeVersion: 0, paused: false, unavailable: false, reason: "RELEASE_AUTHORIZATION_NOT_FOUND",
};
async function render(changes: Partial<CheckoutPanel> = {}, owner = true, canManage = true) {
  await act(async () => root.render(React.createElement(CustomerCheckoutControls, {
    panel: { ...initial, ...changes }, owner, canManage,
  })));
}
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", api.mockReset());
  router.refresh.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

it("shows the effective result only after refresh, independently of test uploads", async () => {
  await render();
  expect(host.querySelector("input")).toBeNull();
  api.mockResolvedValueOnce(Response.json({ control: { version: 4 } }));
  await act(async () => button("Enable live checkout")!.click());
  expect(api.mock.calls[0][0]).toBe("/api/admin/production-readiness/control");
  expect(JSON.parse(api.mock.calls[0][1].body)).toMatchObject({ action: "ENABLE_DIGITAL", expectedVersion: 3, scopeVersion: 0 });
  expect(router.refresh).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Live checkout enabled");
  await render({ canEnableDigital: false, version: 4, parcelOpen: true, shopOpen: false, shopIncluded: false, reason: null });
  expect(host.textContent).toContain("Live checkout enabled");
  expect(host.textContent).toContain("Outside selected services");
  expect(button("Pause new orders")).toBeTruthy();
});
it("prevents a misleading enable button for non-owners and reports stale changes", async () => {
  await render({ parcelContentsReady: false }, false);
  expect(host.textContent).toContain("Review parcel contents");
  expect(button("Enable live checkout")).toBeUndefined();
  await render({ canEnableDigital: false, paused: true, reason: "COMMERCIAL_ACTIVATION_PAUSED" }, false, false);
  expect(button("Resume checkout")).toBeUndefined();
  await render({ canEnableDigital: false, paused: true, reason: "COMMERCIAL_ACTIVATION_PAUSED" });
  api.mockResolvedValueOnce(Response.json({ error: "The checkout setting changed." }, { status: 409 }));
  await act(async () => button("Resume checkout")!.click());
  expect(host.querySelector("[role=alert]")?.textContent).toContain("setting changed");
  expect(router.refresh).toHaveBeenCalledOnce();
});

it("offers personal COD separately to the owner only and sends the displayed policy versions", async () => {
  const panel = { canEnableDigital: false, parcelOpen: true, personalCod: { enabled: false, current: 0, policies: ["standard:1", "express:3"] } };
  const label = "Enable parcel COD for 2 approved policies";
  await render(panel, false);
  expect(button(label)).toBeUndefined();
  await render(panel);
  api.mockResolvedValueOnce(Response.json({ control: { version: 4 } }));
  await act(async () => button(label)!.click());
  expect(JSON.parse(api.mock.calls[0][1].body)).toMatchObject({
    action: "ENABLE_PARCEL_COD", expectedVersion: 3, scopeVersion: 0, policies: panel.personalCod.policies,
  });
  expect(router.refresh).toHaveBeenCalledTimes(1);
});
