// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RemoveDeliveryPackage } from "@/components/admin/RemoveDeliveryPackage";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

it.each([true, false])("requires confirmation, a reason and the exact package before removal, success=%s", async ok => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const target = { storeId: "shop", offerReference: "offer-ref", offerVersion: 5, revision: crypto.randomUUID(), expectedActiveVersion: 7 };
  const post = vi.fn().mockResolvedValue({ ok, status: ok ? 200 : 409, json: async () =>
    ok ? { status: "DELETED", offerReference: target.offerReference } : { error: "Measurements changed" } });
  vi.stubGlobal("fetch", post);
  refresh.mockClear();
  try {
    await act(async () => root.render(createElement(RemoveDeliveryPackage, { target, sku: "APPLE" })));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Existing orders are kept");
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("form")).toBeNull();
    await act(async () => host.querySelector("button")!.click());
    const reason = host.querySelector("textarea")!;
    reason.value = "            ";
    const confirm = host.querySelector<HTMLButtonElement>('[type="submit"]')!;
    await act(async () => confirm.click());
    expect(post).not.toHaveBeenCalled();
    reason.value = "Incorrect weight on label";
    await act(async () => { confirm.click(); confirm.click(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({ ...target, action: "DELETE_PACKAGE", reason: reason.value });
    expect(refresh).toHaveBeenCalledTimes(ok ? 1 : 0);
    expect(host.textContent).toContain(ok ? "Package deleted" : "Refresh store");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
