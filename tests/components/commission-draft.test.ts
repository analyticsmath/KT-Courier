// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { planInstant, planInput } from "@/components/admin/commission-display";
import { CommissionPlanDraftForm } from "@/components/admin/CommissionPlanDraftForm";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it.each([["store", "8.25", 825], ["", "30", 3000]] as const)("saves %s percentages exactly and links to the new draft", async (store, rate, bps) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ plan: { id: "p1", publicReference: "CP-123" } }) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(CommissionPlanDraftForm, {
      selectedStoreId: store, stores: [{ id: "store", name: "Test store" }],
    })));
    expect(host.querySelector('button[value="activate"]')).toBeNull();
    const form = host.querySelector("form")!;
    const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
    field("ratePercent").value = rate;
    field("effectiveFrom").value = "2026-12-30T10:00";
    field("effectiveUntil").value = "2026-12-29T10:00";
    await act(async () => form.requestSubmit());
    expect(post).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("end time");
    field("effectiveUntil").value = "";
    await act(async () => form.requestSubmit());
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(post.mock.calls[0][1].body)).toMatchObject({
      scopeKey: store ? "STORE:store" : "GLOBAL:COURIER_ORDER",
      rules: [{ rateBasisPoints: bps }], effectiveUntil: null, effectiveFrom: "2026-12-30T08:00:00.000Z",
    });
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/admin/commission-plans/p1");
    expect(host.textContent).toContain("Draft CP-123 created");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("preserves an unchanged plan instant when editing in SAST across midnight", () => {
  const original = "2026-12-30T23:55:21.789Z";
  expect(planInput(original)).toBe("2026-12-31T01:55");
  expect(planInstant(planInput(original), original)).toBe(original);
});

it("requires an explicit owner action and a matching active agreement before returning to store setup", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const plan = { id: "plan", publicReference: "CP-123", scopeKey: "STORE:store" };
  const post = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ plan: { ...plan, status: "DRAFT" } }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ plan: { ...plan, status: "ACTIVE" } }) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(CommissionPlanDraftForm, {
      canActivate: true, selectedStoreId: "store", stores: [{ id: "store", name: "Test store" }],
    })));
    host.querySelector<HTMLInputElement>('[name="ratePercent"]')!.value = "8.75";
    host.querySelector<HTMLInputElement>('[name="effectiveFrom"]')!.value = "2027-01-01T10:00";
    const activate = host.querySelector<HTMLButtonElement>('button[value="activate"]')!;
    await act(async () => activate.click());
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    expect(host.querySelector("a")).toBeNull();
    await act(async () => activate.click());
    expect(JSON.parse(post.mock.calls[1][1].body)).toMatchObject({ activate: true, scopeKey: plan.scopeKey, rules: [{ rateBasisPoints: 875 }] });
    expect(post.mock.calls[0][1].body).toBe(post.mock.calls[1][1].body);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/admin/stores/store");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
