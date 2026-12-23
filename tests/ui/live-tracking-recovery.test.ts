// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CourierTrackingMap } from "@/components/maps/CourierTrackingMap";
import { DriverLiveLocationSharing } from "@/components/driver/DriverLiveLocationSharing";

const api = vi.fn();
const reply = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => data });
const fix = (age: number) => ({ latitude: -26.2, longitude: 28.04, observedAt: new Date(Date.now() - age).toISOString() });
const parcel = () => reply({ data: { active: true, latestKnownLocation: fix(0) } });
let host: HTMLElement;
let root: Root;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T09:30:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY", "");
  vi.stubGlobal("fetch", api.mockReset());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function display(reference: string, scope: "MARKETPLACE" | "PARCEL" = "PARCEL") {
  await act(async () => root.render(React.createElement(CourierTrackingMap, { reference, scope })));
}
async function changeVisibility(state: DocumentVisibilityState) {
  visibility = state;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

it("expires each store's location on its own clock, even between requests", async () => {
  api.mockResolvedValueOnce(reply({ marketplaceOrderReference: "a", storeOrders: [
    { storeOrderReference: "b", storeName: "Bakery", liveLocation: { ...fix(179_000), isQaSimulated: true } },
    { storeOrderReference: "c", storeName: "Cafe", liveLocation: fix(171_000) },
  ] }));
  await display("a", "MARKETPLACE");
  expect(host.querySelectorAll("li")).toHaveLength(2);
  expect(host.textContent).toContain("Simulated QA");
  await advance(1_001);
  expect(host.textContent).toContain("Cafe");
  expect(host.textContent).not.toContain("Bakery");
  expect(host.textContent).not.toContain("Simulated QA");
  await advance(8_000);
  expect(host.querySelector("li")).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

it("aborts a stalled poll, retries and ignores the late response after access ends", async () => {
  let late!: (value: unknown) => void;
  api.mockResolvedValueOnce(parcel())
    .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce(reply({}, 403));
  await display("order");
  expect(host.textContent).toContain("SAST");
  await advance(42_000);
  expect(api.mock.calls[1][1].signal.aborted).toBe(true);
  expect(host.querySelector("li")).toBeNull();
  await advance(30_000);
  await act(async () => late(parcel()));
  await advance(90_000);
  expect(host.querySelector("li")).toBeNull();
  expect(api).toHaveBeenCalledTimes(3);
});

it("clears on hide, refetches on return and never carries a fix between orders", async () => {
  api.mockImplementationOnce(parcel).mockImplementationOnce(parcel).mockImplementationOnce(() => new Promise(() => {}));
  await display("first");
  await changeVisibility("hidden");
  await advance(60_000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(host.querySelector("li")).toBeNull();
  await changeVisibility("visible");
  expect(host.querySelector("li")).not.toBeNull();
  await display("another");
  expect(host.querySelector("li")).toBeNull();
  expect(api.mock.calls[2][0]).toBe("/api/tracking/orders/another/location");
});

function gps() {
  const watchPosition = vi.fn().mockReturnValue(0);
  const clearWatch = vi.fn();
  const getCurrentPosition = vi.fn();
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { geolocation: { watchPosition, clearWatch, getCurrentPosition } });
  return { watchPosition, clearWatch, getCurrentPosition };
}
const reading = () => ({
  coords: { latitude: -26.201, longitude: 28.043, accuracy: 10, heading: NaN, speed: null },
  timestamp: Date.now(),
});
async function startDriver() {
  await act(async () => root.render(React.createElement(DriverLiveLocationSharing, { assignmentId: "a", assignmentVersion: 2 })));
  await act(async () => host.querySelector("button")!.click());
}

it("recovers from a stalled upload with fresh stationary GPS, and stops on tab change", async () => {
  const device = gps();
  api.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(reply({ validationStatus: "ACCEPTED" }));
  await startDriver();
  const send = device.watchPosition.mock.calls[0][0];
  await act(async () => send({ ...reading(), timestamp: NaN }));
  expect(api).not.toHaveBeenCalled();
  await act(async () => send(reading()));
  expect(JSON.parse(api.mock.calls[0][1].body)).not.toHaveProperty("headingDegrees");
  await advance(15_000);
  expect(api.mock.calls[0][1].signal.aborted).toBe(true);
  await advance(30_000);
  expect(device.getCurrentPosition).toHaveBeenCalledTimes(1);
  const refresh = device.getCurrentPosition.mock.calls[0][0];
  await act(async () => refresh(reading()));
  expect(host.textContent).toContain("Verified location shared");
  expect(JSON.parse(api.mock.calls[1][1].body).clientCapturedAt).toBe(new Date().toISOString());
  await changeVisibility("hidden");
  await changeVisibility("visible");
  await advance(90_000);
  await act(async () => refresh(reading()));
  expect(device.clearWatch).toHaveBeenCalledWith(0);
  expect(device.getCurrentPosition).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledTimes(2);
});

it("stops collecting GPS when the server revokes assignment access", async () => {
  const device = gps();
  api.mockResolvedValueOnce(reply({}, 409));
  await startDriver();
  await act(async () => device.watchPosition.mock.calls[0][0](reading()));
  expect(host.textContent).toContain("assignment or session changed");
  await advance(90_000);
  expect(device.clearWatch).toHaveBeenCalledWith(0);
  expect(device.getCurrentPosition).not.toHaveBeenCalled();
});
