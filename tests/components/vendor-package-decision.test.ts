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
