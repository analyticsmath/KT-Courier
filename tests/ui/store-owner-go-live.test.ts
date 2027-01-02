// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { StoreOwnerGoLivePanel } from "@/components/admin/StoreOwnerGoLivePanel";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
afterEach(() => { vi.unstubAllGlobals(); refresh.mockReset(); });

it("requires a truthful review and submits the displayed seller version through one owner action", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    state: "NOT_READY", completed: ["Seller identity and supporting evidence approved."],
    blockers: ["Save a confirmed collection address."], blockerCodes: ["MISSING_MAP_PROOF"], coverageRegion: null, publiclyVisible: false,
  }) });
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const expected = { ownerId: "owner", status: "PENDING" as const, updatedAt: "2026-12-31T09:00:00.000Z", storeRevision: 2, globalRevision: 3 };
  const proposal = { reference: "SID-PROPOSAL-1", updatedAt: expected.updatedAt, version: "SELLER_V1", eligible: true };
  try {
    await act(async () => root.render(React.createElement(StoreOwnerGoLivePanel, {
      storeId: "store-123", expected, proposal, hasCurrentSeller: false, alreadyLive: false,
    })));
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === "Approve and go live")!;
    const review = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const note = host.querySelector('input:not([type="checkbox"])') as HTMLInputElement;
    expect(button.disabled).toBe(true);
    await act(async () => review.click());
    expect(button.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(note, "Checked actual supporting document and business details.");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/admin/stores/store-123/go-live");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      expected, confirmReview: true,
      sellerReview: { proposalReference: proposal.reference, expectedUpdatedAt: proposal.updatedAt, action: "APPROVE", confirmIndependentReview: true },
    });
    expect(host.textContent).toContain("Store requires further attention.");
    expect(host.textContent).toContain("Seller identity and supporting evidence approved.");
    expect(host.textContent).toContain("Save a confirmed collection address.");
    expect(host.querySelector('a[href="#manage-pickup-address"]')?.textContent).toBe("Edit collection address");
    expect(host.textContent).not.toContain("Store is live and marketplace card checkout is enabled.");
    expect(button.disabled).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("clears review consent when the saved store or seller revision changes underneath the panel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const expected = { ownerId: "owner", status: "ACTIVE" as const, updatedAt: "2026-12-31T09:00:00.000Z", storeRevision: 2, globalRevision: 3 };
  const props = { storeId: "store-123", expected, proposal: null, hasCurrentSeller: true, alreadyLive: false };
  try {
    await act(async () => root.render(React.createElement(StoreOwnerGoLivePanel, props)));
    const review = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const note = host.querySelector('input:not([type="checkbox"])') as HTMLInputElement;
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === "Approve and go live")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(note, "Reviewed current saved details.");
      note.dispatchEvent(new Event("input", { bubbles: true }));
      review.click();
    });
    expect(button.disabled).toBe(false);
    await act(async () => root.render(React.createElement(StoreOwnerGoLivePanel, {
      ...props, expected: { ...expected, storeRevision: 3, updatedAt: "2026-12-31T10:00:00.000Z" },
    })));
    expect(review.checked).toBe(false);
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
