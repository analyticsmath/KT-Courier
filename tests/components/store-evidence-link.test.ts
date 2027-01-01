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
    expect(submit.textContent).toBe("Upload and submit seller identity");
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

it("reuses the same command after lost confirmation and displays the stored decision", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const reference = "PMO-11111111-1111-4111-8111-111111111111";
  const post = vi.fn()
    .mockRejectedValueOnce(new DOMException("Connection timed out", "TimeoutError"))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ proposal: { storeId: "wrong" } }) })
    .mockImplementation(async (_url: string, init: RequestInit) => ({
      ok: true, json: async () => ({ proposal: {
        storeId: "selected", reference: "SLP-12345678", status: "REJECTED",
        input: JSON.parse(String(init.body)),
      } }),
    }));
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(StoreSellerIdentityForm, {
      storeId: "selected", currentReference: null, existingEvidence: [{ publicReference: reference, uploadedAt: "2026-01-01" }],
    })));
    const picker = host.querySelector<HTMLSelectElement>("#seller-existing-evidence")!;
    picker.value = reference;
    await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    const form = host.querySelector("form")!;
    const name = host.querySelector<HTMLInputElement>("#seller-legal-name")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Example owner");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelector<HTMLInputElement>('[name="confirmSuppliedDetails"]')!.click();
    });
    const submit = () => act(async () => { form.requestSubmit(); });
    await submit();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].signal).toBeDefined();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Retry");
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Retry");
    await submit();
    expect(post).toHaveBeenCalledTimes(3);
    expect(new Set(post.mock.calls.map(call => call[1].body)).size).toBe(1);
    expect(JSON.parse(post.mock.calls[0][1].body)).toMatchObject({
      legalName: "Example owner", operationId: expect.any(String), sourceEvidenceReference: reference,
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("rejected");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps corrections but requires a fresh confirmation and submits only a successfully uploaded document", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const ref = "PMO-11111111-1111-4111-8111-111111111111";
  const post = vi.fn()
    .mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Upload failed" }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ document: { publicReference: ref } }) })
    .mockImplementation(async (_url: string, init: RequestInit) => ({
      ok: true, json: async () => ({ proposal: {
        storeId: "selected", reference: "SLP-12345678", status: "PENDING_REVIEW", input: JSON.parse(String(init.body)),
      } }),
    }));
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(StoreSellerIdentityForm, {
      storeId: "selected", currentReference: null, previous: {
        legalName: "Example owner", tradingName: "Example shop", vatRegistrationStatus: "NOT_REGISTERED", invoiceClassification: "RECEIPT",
      },
    })));
    const file = host.querySelector<HTMLInputElement>("#seller-evidence-file")!;
    const form = host.querySelector("form")!;
    const check = host.querySelector<HTMLInputElement>('[name="confirmSuppliedDetails"]')!;
    expect(check.checked).toBe(false);
    expect(host.querySelector<HTMLInputElement>("#seller-evidence-reference")!.value).toBe("");
    Object.defineProperty(file, "files", { value: [new File(["sample"], "seller.pdf", { type: "application/pdf" })] });
    await act(async () => { file.dispatchEvent(new Event("change", { bubbles: true })); check.click(); });
    await act(async () => form.requestSubmit());
    expect(post).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Upload failed");
    await act(async () => form.requestSubmit());
    expect(post.mock.calls.map(c => c[0])).toEqual([
      "/api/store/seller-identity/documents?storeId=selected", "/api/store/seller-identity/documents?storeId=selected",
      "/api/store/seller-identity?storeId=selected",
    ]);
    expect(JSON.parse(post.mock.calls[2][1].body)).toMatchObject({
      legalName: "Example owner", tradingName: "Example shop", sourceEvidenceReference: ref, confirmSuppliedDetails: true,
    });
    expect(host.textContent).toContain("Seller identity submitted");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("starts a renewal after the approved version and checks the end date before uploading", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const post = vi.fn();
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(StoreSellerIdentityForm, {
      currentReference: "SID-approved", approvedStart: "2099-05-01T11:48:30.000Z",
      previous: { legalName: "Example seller", vatRegistrationStatus: "NOT_REGISTERED", invoiceClassification: "RECEIPT" },
    })));
    const start = host.querySelector<HTMLInputElement>('[name="effectiveFrom"]')!;
    expect(start.min).toBe("2099-05-01T11:49");
    expect(start.value).toBe(start.min);
    const file = host.querySelector<HTMLInputElement>("#seller-evidence-file")!;
    Object.defineProperty(file, "files", { value: [new File(["sample"], "seller.pdf", { type: "application/pdf" })] });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
      host.querySelector<HTMLInputElement>('[name="confirmSuppliedDetails"]')!.click();
      host.querySelector<HTMLInputElement>('[name="effectiveUntil"]')!.value = start.value;
    });
    await act(async () => host.querySelector("form")!.requestSubmit());
    expect(post).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("end date");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
