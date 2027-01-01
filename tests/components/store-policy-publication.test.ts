// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoreOrderPolicyManager } from "@/components/store-orders/StoreOrderPolicyManager";
import { INITIAL_STORE_ORDER_POLICY_PROPOSAL } from "@/lib/store-orders/initial-operational-policy";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

it("binds owner activation to the displayed active version and keeps ordinary review separate", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const policy = { ...INITIAL_STORE_ORDER_POLICY_PROPOSAL, publicReference: "current", status: "ACTIVE",
    approvedByUserId: "user", effectiveFrom: "2026-01-01T00:00:00.000Z", effectiveUntil: null, handoffVerificationMode: "TWO_PARTY_CHALLENGE" };
  const initialPolicies = [policy, { ...policy, publicReference: "replacement", status: "DRAFT", versionNumber: 2 },
    { ...policy, publicReference: "reviewed", status: "APPROVED", versionNumber: 3 }];
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ policy: { ...policy, publicReference: "replacement" } }) });
  vi.stubGlobal("fetch", post);
  const render = (isSuperAdmin: boolean, canApprove = true) => act(async () => root.render(
    createElement(StoreOrderPolicyManager, { initialPolicies, actorId: "user", isSuperAdmin, canApprove })));
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label);
  try {
    await render(false);
    expect(button("Activate approved policy")).toBeUndefined();
    expect(button("Save, approve and activate")).toBeUndefined();
    expect(button("Submit for review")).toBeDefined();
    await render(true, false);
    expect(button("Approve and activate")).toBeUndefined();
    await render(true);
    expect(button("Activate approved policy")).toBeDefined();
    await act(async () => { button("Approve and activate")!.click(); button("Approve and activate")!.click(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({
      action: "publish", reference: "replacement", expectedStatus: "DRAFT", expectedActive: "current",
    });
    expect(refresh).toHaveBeenCalledOnce();
    host.querySelector<HTMLInputElement>('[name="effectiveFrom"]')!.value = "2026-01-01T10:00";
    await act(async () => button("Save, approve and activate")!.click());
    expect(JSON.parse(post.mock.calls[1][1].body)).toMatchObject({ action: "saveAndActivate", expectedActive: "current", versionNumber: 4 });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
