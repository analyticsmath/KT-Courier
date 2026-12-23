// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrackingShareClient } from "@/components/tracking/TrackingShareClient";
import type { PublicTrackingStatusProjection } from "@/lib/shipment-documents/contracts";

const router = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const api = vi.fn();
let root: Root;
let host: HTMLDivElement;

function shipment(): PublicTrackingStatusProjection {
  return {
    grantRef: "TRK-123", orderNumber: "KT-TEST", status: "IN_TRANSIT", statusLabel: "In transit",
    statusTone: "information", deliveryTypeLabel: "Courier", parcelCount: 1,
    pickupArea: "Johannesburg", dropoffArea: "Pretoria", createdAtIso: new Date().toISOString(),
    createdAtSast: "Today", scheduledForIso: null, scheduledForSast: null,
    deliveredAtIso: null, deliveredAtSast: null, expiresAtIso: new Date(Date.now() + 90_000).toISOString(),
    expiresAtSast: "Today", milestones: [], issuer: null,
  };
}

async function render(initialProjection: PublicTrackingStatusProjection | null, expectedGrantRef: string | null = "TRK-123") {
  await act(async () => root.render(React.createElement(React.StrictMode, null,
    React.createElement(TrackingShareClient, { initialProjection, expectedGrantRef }))));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", api.mockReset());
  window.history.replaceState(null, "", "/track/share");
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

it("exchanges a fragment once in Strict Mode without displaying an earlier cookie's parcel", async () => {
  window.history.replaceState(null, "", "/track/share#token=demo-tracking-token");
  api.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, tracking: shipment(), redirectPath: "https://example.test/" }) });
  await render(shipment(), null);
  expect(api).toHaveBeenCalledOnce();
  expect(window.location.href).not.toContain("demo-tracking-token");
  expect(router.replace).toHaveBeenCalledWith("/track/share?g=TRK-123");
  expect(host.textContent).not.toContain("KT-TEST");
});

it("follows refreshed delivery progress, then removes the shipment when revoked", async () => {
  await render(shipment());
  expect(host.textContent).toContain("In transit");
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(router.refresh).toHaveBeenCalledOnce();
  await render({ ...shipment(), status: "DELIVERED", statusLabel: "Delivered" });
  expect(host.textContent).toContain("Delivered");
  await render(null);
  expect(host.textContent).not.toContain("KT-TEST");
  expect(host.textContent).toContain("Tracking link unavailable");
});

it("hides a parcel at the link deadline independently of the next refresh", async () => {
  await render(shipment());
  await act(async () => { await vi.advanceTimersByTimeAsync(90_001); });
  expect(host.textContent).not.toContain("KT-TEST");
});

it("only confirms a cleared session after the cookie deletion succeeds", async () => {
  await render(shipment());
  api.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({ cleared: true }) });
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("Could not clear");
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("session cleared");
  expect(host.textContent).not.toContain("KT-TEST");
});
