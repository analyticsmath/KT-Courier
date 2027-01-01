// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SuperAdminCommerceDesk } from "@/components/admin/SuperAdminCommerceDesk";
import { StoreCatalogProductActions } from "@/components/catalog/StoreCatalogProductActions";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const send = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", send);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it("allows the first vendor invitation before any store exists", async () => {
  await act(async () => root.render(createElement(SuperAdminCommerceDesk)));
  const select = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!.click();
  await act(async () => select("Invite vendor"));
  const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(submit().disabled).toBe(false);
  const data = { storeName: "Apples", contactName: "Store Owner", email: "vendor@example.test" };
  for (const [name, value] of Object.entries(data)) host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value = value;
  send.mockResolvedValue({ ok: true, json: async () => ({ invitation: { signupUrl: "/signup?invite=sample" } }) });
  await act(async () => submit().click());
  expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ action: "INVITE_STORE_OWNER", data });
  expect(host.textContent).toContain("/signup?invite=sample");
  await act(async () => select("New product"));
  expect(submit().disabled).toBe(true);
  await act(async () => select("Invite vendor"));
  expect(host.textContent).not.toContain("/signup?invite=sample");
});
it("saves a managed draft under the administrator's session without offering seller submission", async () => {
  const product = { publicReference: "CP-" + "B".repeat(32), title: "Apples", version: 3, description: null };
  await act(async () => root.render(createElement(StoreCatalogProductActions, {
    product, canManage: true, canSubmit: false, managedStoreId: "managed-store",
  })));
  expect(host.textContent).not.toContain("Submit product for review");
  const input = host.querySelector<HTMLInputElement>("#product-edit-title")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Fresh apples");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  send.mockResolvedValue({ ok: true, json: async () => ({ product: { ...product, version: 4, status: "DRAFT" } }) });
  await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(send).toHaveBeenCalledWith("/api/admin/super-admin/commerce", expect.objectContaining({ method: "POST" }));
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({
    action: "UPDATE_PRODUCT_TEXT", data: { ...product, title: "Fresh apples", storeId: "managed-store", operationId: expect.any(String) },
  });
  expect(host.textContent).toContain("Product confirmed as draft");
});

it("pages through stores and discards a delayed product response when the administrator switches sellers", async () => {
  const reply = (value: string, hasNext = false) => ({ ok: true, json: async () => ({ items: [{ value, label: value }], hasNext }) });
  let finish!: (result: ReturnType<typeof reply>) => void;
  const delayed = new Promise<ReturnType<typeof reply>>(resolve => { finish = resolve; });
  send.mockImplementation(async (url: string, request: RequestInit) => {
    expect(url).toBe("/api/admin/super-admin/commerce?lookup=options");
    const search = new URLSearchParams(JSON.parse(String(request.body)));
    if (search.get("kind") === "stores") return search.get("page") === "1" ? reply("store-A", true) : reply("store-B");
    return search.get("storeId") === "store-A" ? delayed : reply("product-B");
  });
  await act(async () => root.render(createElement(SuperAdminCommerceDesk)));
  const click = (name: string) => act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === name)!.click());
  await click("Product images");
  const selectStore = (name: string) => act(async () => {
    const select = host.querySelector<HTMLSelectElement>('select[name="storeId"]')!;
    select.value = name;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await selectStore("store-A");
  await click("Next");
  await selectStore("store-B");
  await act(async () => finish(reply("product-A")));
  expect(host.textContent).not.toContain("product-A");
  expect(host.textContent).toContain("product-B");
  expect(host.querySelector<HTMLSelectElement>('select[name="productReference"]')?.value).toBe("");
});

it("sends the exact displayed offer revisions together and reuses the receipt on retry", async () => {
  send.mockReset();
  window.history.replaceState(null, "", "/store/catalog/products/CP-1?storeId=store-A");
  const product = { publicReference: "CP-1", version: 4, title: "Tea", description: null };
  const offers = [{ publicReference: "CO-A", version: 3, priceReference: "CPR-A", sku: "TEA", price: "R 20.00" }];
  await act(async () => root.render(createElement(StoreCatalogProductActions, { product, offers, canManage: true, canSubmit: true })));
  const submit = [...host.querySelectorAll("button")].find(button => button.textContent === "Submit product and offer for review")!;
  expect(host.textContent).toContain("R 20.00");
  send.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce({ ok: true, json: async () => ({ product: { ...product, version: 5, status: "SUBMITTED" } }) });
  await act(async () => submit.click());
  await act(async () => submit.click());
  expect(send.mock.calls[0][0]).toBe("/api/store/catalog/products/CP-1/submit?storeId=store-A");
  expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
    operationId: expect.any(String), version: 4, offers: [{ publicReference: "CO-A", version: 3, priceReference: "CPR-A" }],
  });
  expect(send.mock.calls[1][1].body).toEqual(send.mock.calls[0][1].body);
  window.history.replaceState(null, "", "/");
});
