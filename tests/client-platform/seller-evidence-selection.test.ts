// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { StoreSellerIdentityForm } from "@/components/store/StoreSellerIdentityForm";

afterEach(() => vi.unstubAllGlobals());
it("clears the previously uploaded reference when a different document is selected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ document: { publicReference: "PMO-12345678-1234-1234-1234-123456789012" } }) }));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(StoreSellerIdentityForm, { currentReference: null })); });
    const input = host.querySelector<HTMLInputElement>('#seller-evidence-file')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["first"], "first.pdf", { type: "application/pdf" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === "Upload supporting document")!;
    await act(async () => { button.click(); });
    const reference = host.querySelector<HTMLInputElement>('#seller-evidence-reference')!;
    expect(reference.value).toBe("PMO-12345678-1234-1234-1234-123456789012");
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["second"], "second.pdf", { type: "application/pdf" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(reference.value).toBe("");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("leaves the version unassigned for corrected seller submissions unless the owner explicitly enters one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ document: { publicReference: "PMO-12345678-1234-1234-1234-123456789012" } }) })
    .mockResolvedValue({ ok: true, json: async () => ({ reference: "SLP-reviewed" }) });
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(StoreSellerIdentityForm, { currentReference: "seller-current" })); });
    // React tracks input values. Use the native setter to exercise actual typing.
    const type = async (name: string, value: string) => {
      const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await type("legalName", "Pammy Bakes");
    const version = host.querySelector<HTMLInputElement>('input[name="identityVersion"]')!;
    expect(version.value).toBe("");
    expect(version.placeholder).toContain("PAMMY_BAKES_V1");

    const input = host.querySelector<HTMLInputElement>("#seller-evidence-file")!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["evidence"], "proof.pdf", { type: "application/pdf" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { Array.from(host.querySelectorAll("button")).find(item => item.textContent === "Upload supporting document")!.click(); });
    const form = host.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const body = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(body).toMatchObject({ expectedIdentityReference: "seller-current", legalName: "Pammy Bakes" });
    expect(body).not.toHaveProperty("identityVersion");

    await type("identityVersion", "PAMMY_BAKES_V5");
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({ identityVersion: "PAMMY_BAKES_V5" });
  } finally { await act(async () => root.unmount()); host.remove(); }
});
