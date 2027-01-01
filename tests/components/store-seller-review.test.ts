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

it("records the reviewer's explicit confirmation for approval and requires feedback for rejection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const reference = "SLP-11111111";
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ proposal: { reference, status: "APPROVED" } }) });
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(createElement(StoreSellerIdentityReview, {
      storeId: "store", proposalReference: reference, updatedAt: "2026-12-29T10:00:00.000Z",
    })));
    const [approve, reject] = host.querySelectorAll("button");
    expect(approve.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(reject.disabled).toBe(true);
    expect(approve.disabled).toBe(false);
    await act(async () => approve.click());
    expect(JSON.parse(post.mock.calls[0][1].body)).toMatchObject({
      action: "APPROVE", confirmIndependentReview: true, reason: expect.stringContaining("Reviewer confirmed"),
    });
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
