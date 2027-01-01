// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MarketplaceDeliveryPolicyManager } from "@/components/admin/MarketplaceDeliveryPolicyManager";

it.each([true, false])("keeps UTC tariff windows and only offers direct signing to the owner, owner=%s", async isSuperAdmin => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({
    status: isSuperAdmin ? "ACTIVE" : "DRAFT", effectiveFrom: "2099-01-01T10:00:00Z",
  }) }).mockResolvedValueOnce({ ok: true, json: async () => [] });
  vi.stubGlobal("fetch", request);
  try {
    await act(async () => root.render(createElement(MarketplaceDeliveryPolicyManager,
      { initial: [], actorId: "operator", canManage: true, isSuperAdmin })));
    await act(async () => host.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
    expect(host.querySelectorAll("fieldset")).toHaveLength(2);
    await act(async () => host.querySelectorAll<HTMLButtonElement>('button[type="button"]')[1].click());
    expect(host.querySelectorAll("fieldset")).toHaveLength(1);
    const fields = { "0-key": "BAND_1", "0-fee": "15.00", "0-minimumFee": "2.00", "0-highRiskSurcharge": "0.00",
      "0-province": "Gauteng", "0-minDistanceKm": "0", "0-maxDistanceKm": "20",
      effectiveFrom: "2099-01-01T10:00", reason: "Approved delivery coverage" };
    for (const [name, value] of Object.entries(fields))
      host.querySelector<HTMLInputElement>(`[name="${name}"]`)!.value = value;
    const direct = host.querySelector<HTMLButtonElement>('button[value="SAVE_AND_ACTIVATE"]');
    expect(Boolean(direct)).toBe(isSuperAdmin);
    const button = direct ?? host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => { button.click(); button.click(); });
    expect(request).toHaveBeenCalledTimes(2);
    const body = JSON.parse(request.mock.calls[0][1].body);
    expect(body.action).toBe(isSuperAdmin ? "SAVE_AND_ACTIVATE" : undefined);
    expect(body.effectiveFrom).toBe("2099-01-01T10:00:00.000Z");
    expect(body.rules).toHaveLength(1);
    expect(host.textContent).toContain(isSuperAdmin ? "approved and scheduled" : "audit history saved");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
