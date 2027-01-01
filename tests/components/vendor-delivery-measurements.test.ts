// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StorePackagingManager } from "@/components/catalog/StorePackagingManager";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

it("targets the requested SKU, keeps per-offer edits and avoids resubmitting identical measurements", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const offers = ["one", "two"].map(key => ({ publicReference: "CO-offer-" + key, storeSku: key }));
  const initial = [{ offerReference: offers[1].publicReference, revision: crypto.randomUUID(), submittedAt: new Date().toISOString(),
    lengthCm: 10, widthCm: 8, heightCm: 5, weightKg: 1, description: "Single boxed unit" }];
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ declaration: { ...initial[0], lengthCm: 11, revision: crypto.randomUUID() } }) });
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(StorePackagingManager, { offers, initial, approvedRevisions: [initial[0].revision], preferredOffer: offers[1].publicReference })));
    const picker = host.querySelector("select")!;
    const input = host.querySelector<HTMLInputElement>("#vendor-package-lengthCm")!;
    expect(picker.value).toBe(offers[1].publicReference);
    expect(input.value).toBe("10");
    expect(host.textContent).toContain("Measurements approved for one packed unit");
    expect(host.textContent).toContain("pauses this listing");
    expect(host.querySelector("button")!.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "11");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const item of offers) await act(async () => {
      picker.value = item.publicReference;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(input.value).toBe("11");
    await act(async () => host.querySelector("button")!.click());
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(post.mock.calls[0][1].body)).toMatchObject({ offerReference: offers[1].publicReference,
      expectedRevision: initial[0].revision, packaging: { lengthCm: 11 } });
    expect(host.querySelector("button")!.disabled).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Awaiting packaging review");
    expect(host.textContent).not.toContain("Measurements approved for one packed unit");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
