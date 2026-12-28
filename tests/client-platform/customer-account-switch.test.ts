// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { CustomerAccountSwitch } from "@/components/auth/CustomerAccountSwitch";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
});

async function mount(quoteId?: string, ok = true) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const replace = vi.fn();
  const post = vi.fn().mockResolvedValue({ ok });
  const host = document.createElement("div");
  root = createRoot(host);
  vi.stubGlobal("fetch", post);
  vi.stubGlobal("window", new Proxy(window, {
    get: (target, prop) => prop === "location" ? { replace } : Reflect.get(target, prop, target),
  }));
  await act(async () => root!.render(createElement(CustomerAccountSwitch, quoteId ? { quoteId } : {})));
  return { host, post, replace };
}

it.each([["quote_123", "/quote/book?reference=quote_123"], [undefined, "/cart"]] as const)(
  "switches only on request and preserves the return path %s",
  async (id, path) => {
    const { host, post, replace } = await mount(id);
    expect(post).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    await act(async () => host.querySelector("button")!.click());
    expect(post).toHaveBeenCalledWith("/api/auth/logout", { method: "POST", redirect: "error" });
    expect(replace).toHaveBeenCalledWith("/login?returnUrl=" + encodeURIComponent(path));
  },
);

it("retains the current page and offers recovery when logout fails", async () => {
  const { host, replace } = await mount("quote_123", false);
  await act(async () => host.querySelector("button")!.click());
  expect(replace).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("check the current account");
  expect(host.querySelector("button")?.disabled).toBe(false);
});
