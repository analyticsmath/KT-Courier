// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VendorPackageDecision } from "@/components/admin/VendorPackageDecision";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

it.each([true, false])("binds one click to the displayed store and package revision, success=%s", async ok => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const props = { storeId: "shop", offerReference: "offer-ref", offerVersion: 5, revision: crypto.randomUUID() };
  const post = vi.fn().mockResolvedValue({ ok, status: ok ? 200 : 409, json: async () =>
    ok ? { status: "ACTIVE", offerReference: props.offerReference } : { error: "Measurements changed" } });
  vi.stubGlobal("fetch", post);
  refresh.mockClear();
  try {
    await act(async () => root.render(createElement(VendorPackageDecision, props)));
    const button = host.querySelector("button")!;
    await act(async () => { button.click(); button.click(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe("/api/admin/catalog-packaging-declarations");
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({ ...props, action: "APPROVE_VENDOR_PACKAGE" });
    expect(refresh).toHaveBeenCalledTimes(ok ? 1 : 0);
    expect(host.textContent).toContain(ok ? "Packaging active" : "Measurements changed");
    if (!ok) expect(host.textContent).toContain("Refresh store");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("checks the packed unit before sending the four owner measurements once", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = { storeId: "shop", offerReference: "offer-ref", offerVersion: 5 };
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "ACTIVE", offerReference: props.offerReference }) });
  vi.stubGlobal("fetch", post);
  refresh.mockClear();
  try {
    await act(async () => root.render(createElement(VendorPackageDecision, {
      ...props, limits: [{ lengthCm: 30, widthCm: 15, heightCm: 10, maximumWeightKg: 2 }],
    })));
    expect(host.textContent).toContain("Save and activate");
    const fields = host.querySelectorAll("input");
    expect(fields).toHaveLength(4);
    fields.forEach((field, i) => { field.value = ["23", "10", "8", "5"][i]; });
    await act(async () => host.querySelector("button")!.click());
    expect(post).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("courier limits");
    fields[3].value = "0.75";
    await act(async () => host.querySelector("button")!.click());
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({ ...props, action: "MEASURE_AND_ACTIVATE",
      measurements: { lengthCm: 23, widthCm: 10, heightCm: 8, weightKg: 0.75 } });
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("prefills a KT correction and submits only changed measurements against the displayed revision", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = { storeId: "shop", offerReference: "offer-ref", offerVersion: 5 };
  const correction = { revision: crypto.randomUUID(), measurements: { lengthCm: 25, widthCm: 9, heightCm: 4, weightKg: 0.5 } };
  const post = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "Measurements changed" }) });
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(VendorPackageDecision, { ...props, correction })));
    const weight = host.querySelector<HTMLInputElement>('[name="weightKg"]')!;
    expect(weight.value).toBe("0.5");
    await act(async () => host.querySelector("button")!.click());
    expect(post).not.toHaveBeenCalled();
    weight.value = "0.75";
    await act(async () => host.querySelector("button")!.click());
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({
      ...props, action: "CORRECT_AND_ACTIVATE", revision: correction.revision,
      measurements: { ...correction.measurements, weightKg: 0.75 },
    });
    expect(host.textContent).toContain("Refresh store");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
