// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoreSellerIdentityReview } from "@/components/admin/StoreSellerIdentityReview";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it.each(["APPROVE", "REJECT"])("enables %s after a reason and independent review, without a second reference", async action => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const approve = action === "APPROVE";
  const proposal = { reference: "SLP-12345678", status: approve ? "APPROVED" : "REJECTED" };
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ proposal }) });
  vi.stubGlobal("fetch", post);
  try {
    const updatedAt = "2026-12-29T10:00:00.000Z";
    await act(async () => root.render(createElement(StoreSellerIdentityReview, {
      storeId: "selected", proposalReference: proposal.reference, updatedAt,
      approvalIssue: approve ? null : "This submission has expired.",
    })));
    expect(host.querySelectorAll("input")).toHaveLength(2);
    const [reason, checkbox] = host.querySelectorAll("input");
    const [accept, reject] = host.querySelectorAll("button");
    expect(accept.disabled && reject.disabled).toBe(true);
    const enter = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, value);
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await enter("  too few   ");
    expect(host.textContent).toContain("at least 8");
    await enter("  Checked the seller document  ");
    expect(accept.disabled && reject.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(accept.disabled).toBe(!approve);
    expect(reject.disabled).toBe(false);
    const button = approve ? accept : reject;
    await act(async () => { button.click(); button.click(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe("/api/admin/stores/selected/seller-identity");
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({
      action, reason: "Checked the seller document", confirmIndependentReview: true,
      expectedUpdatedAt: updatedAt, proposalReference: proposal.reference, operationId: expect.any(String),
    });
    expect(host.textContent).toContain(approve ? "Seller identity approved" : "Seller identity rejected");
    expect(accept.disabled && reject.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
