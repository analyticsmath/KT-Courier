// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { StoreSellerIdentityForm } from "@/components/store/StoreSellerIdentityForm";

it("links only the uploaded or reselected store document, including after a failed upload", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const ref = "PMO-11111111-1111-4111-8111-111111111111";
  const previous = "PMO-22222222-2222-4222-8222-222222222222";
  const upload = vi.fn().mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Upload interrupted" }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ document: { publicReference: ref } }) });
  vi.stubGlobal("fetch", upload);
  try {
    await act(async () => root.render(createElement(StoreSellerIdentityForm, { currentReference: null,
      storeId: "selected", existingEvidence: [{ publicReference: previous, uploadedAt: "2026-01-01" }] })));
    const file = host.querySelector<HTMLInputElement>("#seller-evidence-file")!;
    const reference = host.querySelector<HTMLInputElement>("#seller-evidence-reference")!;
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const picker = host.querySelector<HTMLSelectElement>("#seller-existing-evidence")!;
    const send = host.querySelector<HTMLButtonElement>('fieldset button')!;
    const change = (el: HTMLElement) => act(async () => { el.dispatchEvent(new Event("change", { bubbles: true })); });
    picker.value = previous;
    await change(picker);
    expect(reference.value).toBe(previous);
    const clear = vi.fn();
    Object.defineProperties(file, {
      files: { value: [new File(["sample"], "seller.pdf", { type: "application/pdf" })] },
      value: { set: clear, get: () => "seller.pdf" },
    });
    await change(file);
    expect(submit.disabled).toBe(true);
    expect(reference.value).toBe("");
    await act(async () => send.click());
    expect(host.textContent).toContain("Upload interrupted");
    expect(clear).not.toHaveBeenCalled();
    await act(async () => send.click());
    expect(upload.mock.calls[1][0]).toBe("/api/store/seller-identity/documents?storeId=selected");
    expect(clear).toHaveBeenCalledWith("");
    expect(reference.value).toBe(ref);
    expect(submit.disabled).toBe(false);
    expect(host.querySelector("fieldset a")?.getAttribute("href")).toBe("/api/private-media/" + ref);
    await change(file);
    picker.value = previous;
    await change(picker);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(send.disabled).toBe(true);
    expect(reference.value).toBe(previous);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
