// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CommissionPlanActions, CommissionPlanRevision } from "@/components/admin/CommissionPlanActions";
import { CommissionPlanEditor } from "@/components/admin/CommissionPlanEditor";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("keeps approval on the saved revision after a rate edit", async () => {
  const send = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ plan: { id: "plan", status: "ACTIVE" } }) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", send);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const render = (version: number) => act(async () => root.render(
      createElement(CommissionPlanRevision, { key: version },
        createElement(CommissionPlanEditor, { key: "edit", canActivate: true, plan: { id: "plan", version, subjectType: "MARKETPLACE_STORE_ORDER", basisType: "ORDER_SUBTOTAL",
          effectiveFrom: "2026-11-01T00:00:00Z", calculationVersion: "v1",
          rules: [{ publicReference: "CR-1", ruleCode: "STORE", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: version === 1 ? 800 : 900, beneficiaryType: "PLATFORM", priority: 1 }]
        } as never }),
        createElement(CommissionPlanActions, { key: "actions", id: "plan", status: "DRAFT", canReview: true, canApprove: true, ownerVersion: version }),
      ),
    ));
    await render(1);
    const approve = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Approve and activate")!;
    expect(approve().disabled).toBe(false);
    const rate = host.querySelector<HTMLInputElement>('input[name="rule-0-ratePercent"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rate, "9");
      rate.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(approve().disabled).toBe(true);
    approve().click();
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce({ ok: true, json: async () => ({ plan: { id: "plan", version: 5, status: "ACTIVE" } }) });
    await act(async () => host.querySelector<HTMLButtonElement>('button[value="activate"]')!.click());
    expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({
      activate: true, expectedVersion: 1, rules: [{ rateBasisPoints: 900 }],
    });
    expect(host.textContent).toContain("Plan activated");
    send.mockClear();
    await render(2);
    await act(async () => approve().click());
    expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({ approveVersion: 2 });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
