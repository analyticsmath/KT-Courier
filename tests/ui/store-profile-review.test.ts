// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoreProfileSubmission } from "@/components/store/StoreProfileSubmission";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("guides the owner to missing saved fields in this store and returns a correction just once", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const send = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ submittedAt: "2026-12-31T12:00:00Z" }) });
  vi.stubGlobal("fetch", send);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    const render = (missing: ("PICKUP" | "HOURS")[]) => root.render(createElement(StoreProfileSubmission, {
      storeId: "store/2", state: { expectedEventId: "latest", requestedItems: ["HOURS", "PICKUP"], submittedAt: null, missing },
    }));
    await act(async () => render(["PICKUP", "HOURS"]));
    expect(host.textContent).toContain("2 of 4 checks complete");
    expect(host.querySelector('a[href="/store/profile?storeId=store%2F2#trading-hours"]')).toBeTruthy();
    expect(host.querySelector('a[href="/store/profile?storeId=store%2F2#pickup-address"]')).toBeTruthy();
    const submit = host.querySelector("button")!;
    expect(submit.disabled).toBe(true);
    await act(async () => render([]));
    expect([...host.querySelectorAll("strong")].filter(label => label.textContent === "Update requested")).toHaveLength(2);
    expect(submit.disabled).toBe(false);
    await act(async () => { submit.click(); submit.click(); });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("/api/store/profile?storeId=store%2F2", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ submitStoreProfile: { expectedEventId: "latest" } }),
    }));
    expect(host.textContent).toContain("Profile sent for review");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
