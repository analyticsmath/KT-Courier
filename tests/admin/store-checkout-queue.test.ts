// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoreCheckoutBatchPreparation } from "@/components/admin/StoreCheckoutBatchPreparation";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const ready = { accountStatus: "ACTIVE", preflightReady: true };
const pending = { ...ready, independentReviewerStatus: "PENDING_INDEPENDENT_REVIEW" };
const proof = { status: "PENDING_REVIEW", revision: 0, evidenceType: "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF",
  proofOfferReference: "offer-a", proofPriceVersionReference: "price-b" };
const reply = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => data });

async function checkQueue(isSuperAdmin: boolean, responses: ReturnType<typeof reply>[], verify: (host: HTMLElement) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const send = vi.fn(async () => responses.shift());
  vi.stubGlobal("fetch", send);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StoreCheckoutBatchPreparation, {
      stores: [{ id: "bakery/2", name: "Bakery" }], isSuperAdmin,
    })));
    await act(async () => host.querySelector("button")!.click());
    await verify(host);
    return send;
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
}

it("requires an explicit Super Admin decision for a new revision-zero checkout proof", async () => {
  const send = await checkQueue(true, [reply({ preflight: ready }), reply(proof), reply({ status: "APPROVED", revision: 1 })], async host => {
    expect(host.textContent).toContain("Offer offer-a · Price version price-b · Revision 0");
    const approve = host.querySelector("li button") as HTMLButtonElement;
    expect(approve.textContent).toContain("Approve checkout for Bakery");
    await act(async () => { approve.click(); approve.click(); });
    expect(host.textContent).toContain("Checkout approved");
    expect(host.querySelector("li button")).toBeNull();
  });
  expect(send).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenLastCalledWith("/api/admin/stores/bakery%2F2/checkout-certification",
    expect.objectContaining({ method: "PATCH", body: JSON.stringify({ expectedRevision: 0 }) }));
});

it.each([
  [false, pending, proof],
  [true, pending, { ...proof, evidenceType: "OPERATOR_SUPPLIED_EVIDENCE" }],
  [true, { ...pending, preflightReady: false }, proof],
  [true, { ...pending, accountStatus: "SUSPENDED" }, proof],
  [true, pending, { ...proof, proofPriceVersionReference: null }],
] as const)("keeps ordinary, incomplete or blocked reviews read-only (%#)", async (superAdmin, preflight, certification) => {
  const send = await checkQueue(superAdmin, [reply({ preflight, certification })], async host => {
    expect(host.querySelector("li button")).toBeNull();
    expect(host.querySelector("li a")?.getAttribute("href")).toBe("/admin/stores/bakery%2F2#checkout-certification");
  });
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([reply({ error: "Reload" }, 409), reply({ status: "APPROVED", revision: 99 })])(
  "preserves pending evidence and requires fresh results after a conflict or ambiguous decision (%#)", async response => {
    const send = await checkQueue(true, [reply({ preflight: pending, certification: proof }), response], async host => {
      await act(async () => host.querySelector<HTMLButtonElement>("li button")!.click());
      expect(host.textContent).not.toContain("Checkout approved");
      expect(host.querySelector("li button")).toBeNull();
    });
    expect(send).toHaveBeenCalledTimes(2);
  },
);
