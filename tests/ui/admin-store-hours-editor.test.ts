// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoreOperatingHoursEditor } from "@/components/admin/StoreOperatingHoursEditor";
import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("requires an actual confirmation before submitting and displays schedule-specific validation errors", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({
    error: "Validation failed.", fields: { "operatingHours.days.monday": "Closing time must be later than opening time." },
  }) });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StoreOperatingHoursEditor, { storeId: "store-1", initialHours: null })));
    const submit = () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(host.textContent).toContain("only a suggestion");
    await act(async () => { submit(); });
    expect(fetch).not.toHaveBeenCalled();
    const confirm = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
    await act(async () => { confirm.click(); });
    await act(async () => { submit(); });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("/api/admin/stores/store-1", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ operatingHours: DEFAULT_STORE_OPERATING_HOURS }),
    }));
    expect(host.textContent).toContain("Closing time must be later than opening time.");
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals();
  }
});
